import pako from 'pako';

import { getConfig } from './config';
import { extractEpisodeNumber, extractSeasonFromTitle } from './danmaku.client';
import { validateMediaUrl } from './url-guard';

export interface ServerDanmakuEpisode {
  episodeId: string | number;
  episodeTitle: string;
}

export interface ServerDanmakuAnime {
  animeId: string | number;
  animeTitle: string;
  type: string;
  typeDescription: string;
  episodeCount: number;
  episodes: ServerDanmakuEpisode[];
}

export interface ServerDanmakuMatchItem {
  episodeId: string | number;
  animeId: string | number;
  animeTitle: string;
  episodeTitle: string;
  type: string;
  typeDescription: string;
  shift: number;
}

export interface ParsedDanmakuComment {
  time: number;
  type: number;
  color: number;
  text: string;
  size?: number;
  pool?: number;
}

const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
};

const PLATFORM_LABELS: Record<string, string> = {
  qiyi: '爱奇艺',
  bilibili1: '哔哩哔哩',
  qq: '腾讯视频',
  imgo: '芒果TV',
};

function stripHtmlTags(text: string): string {
  return text.replace(/<[^>]+>/g, '').trim();
}

function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）[\]【】《》]/g, '');
}

/**
 * 清洗视频标题中的常见后缀（年份、清晰度、语种、括号标注等），用于二次兜底搜索。
 */
export function cleanDanmakuSearchKeyword(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\([^)]*(?:\d{4}|国语|粤语|中字|双语|HD|4K|1080P|720P|完结|更新)[^)]*\)/gi, ' ')
    .replace(/（[^）]*(?:\d{4}|国语|粤语|中字|双语|HD|4K|1080P|720P|完结|更新)[^）]*）/gi, ' ')
    .replace(/\b(?:1080p|720p|2160p|4k|hd|bd|dvd|webrip|tc|ts)\b/gi, ' ')
    .replace(/(?:国语|粤语|中字|双语|完整版|未删减版|抢先版|高清版)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 去除 XML 1.0 不允许的控制字符并转义 XML 特殊字符，避免 DOMParser 解析失败。
 */
export function sanitizeXmlText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const withoutControl = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  return withoutControl
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function serializeCommentsToXml(
  comments: ParsedDanmakuComment[]
): string {
  const lines = comments
    .filter((item) => item.text && item.text.trim().length > 0)
    .map((item) => {
      const time = Number.isFinite(item.time) ? Math.max(0, item.time).toFixed(2) : '0.00';
      const type = item.type === 4 || item.type === 5 ? item.type : 1;
      const size = item.size && item.size > 0 ? item.size : 25;
      const color =
        Number.isFinite(item.color) && item.color >= 0
          ? Math.floor(item.color)
          : 16777215;
      const pool = item.pool && item.pool >= 0 ? item.pool : 0;
      const text = sanitizeXmlText(item.text.trim());
      return `<d p="${time},${type},${size},${color},0,${pool},0,0">${text}</d>`;
    });

  return `<?xml version="1.0" encoding="UTF-8"?><i><chatserver>moontv</chatserver><chatid>0</chatid><mission>0</mission><maxlimit>8000</maxlimit><state>0</state><real_name>0</real_name><source>k-v</source>${lines.join(
    ''
  )}</i>`;
}

export function serializeCommentsToJson(comments: ParsedDanmakuComment[]): {
  count: number;
  comments: Array<{ cid: number; p: string; m: string; t: number }>;
} {
  const valid = comments.filter((item) => item.text && item.text.trim().length > 0);
  return {
    count: valid.length,
    comments: valid.map((item, idx) => {
      const time = Number.isFinite(item.time) ? Math.max(0, item.time) : 0;
      const type = item.type === 4 || item.type === 5 ? item.type : 1;
      const color =
        Number.isFinite(item.color) && item.color >= 0
          ? Math.floor(item.color)
          : 16777215;
      return {
        cid: idx + 1,
        p: `${time.toFixed(2)},${type},${color},[moontv]`,
        m: item.text.trim(),
        t: time,
      };
    }),
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        ...DEFAULT_HEADERS,
        ...(init.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(limit, Math.max(1, items.length)) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index], index);
      }
    }
  );
  await Promise.all(runners);
  return results;
}

function parseDurationToSeconds(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? Math.floor(raw) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  const parts = trimmed.split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function parseHexColor(color: unknown, fallback = 16777215): number {
  if (typeof color === 'number' && Number.isFinite(color) && color >= 0) {
    return Math.floor(color);
  }
  if (typeof color !== 'string') return fallback;
  const cleaned = color.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return parseInt(cleaned, 16);
  }
  if (/^\d+$/.test(cleaned)) {
    return parseInt(cleaned, 10);
  }
  return fallback;
}

/**
 * 解析外部弹幕 API 根地址：优先使用合法的自定义 `api` 查询参数，其次读取服务端站点配置与环境变量。
 */
export async function resolveExternalDanmakuBaseUrl(
  customApiParam?: string | null
): Promise<string> {
  const candidate = customApiParam?.trim().replace(/\/+$/, '') || '';
  if (candidate) {
    const guard = validateMediaUrl(candidate);
    if (guard.ok) {
      return candidate;
    }
  }

  let serverConfigured = process.env.NEXT_PUBLIC_DANMU_API_BASE_URL || '';
  if ((process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage') !== 'localstorage') {
    try {
      const cfg = await getConfig();
      if (cfg?.SiteConfig?.DanmakuApiBaseUrl) {
        serverConfigured = cfg.SiteConfig.DanmakuApiBaseUrl;
      }
    } catch {
      // 读取数据库配置失败时回退环境变量
    }
  }

  const normalized = serverConfigured.trim().replace(/\/+$/, '');
  if (!normalized) return '';
  const guard = validateMediaUrl(normalized);
  return guard.ok ? normalized : '';
}

export async function proxyExternalDanmakuRequest(
  baseUrl: string,
  pathAndQuery: string,
  init: RequestInit = {}
): Promise<Response | null> {
  const target = `${baseUrl}${pathAndQuery}`;
  const guard = validateMediaUrl(target);
  if (!guard.ok) return null;

  try {
    const response = await fetchWithTimeout(target, init, 10000);
    if (!response.ok) return null;
    return response;
  } catch {
    return null;
  }
}

// ============================================================================
// 内置平台搜索：爱奇艺 (qiyi) / 哔哩哔哩 (bilibili1) / 腾讯视频 (qq) / 芒果TV (imgo)
// ============================================================================

async function searchIqiyi(keyword: string): Promise<ServerDanmakuAnime[]> {
  try {
    const searchUrl = `https://search.video.iqiyi.com/o?if=html5&key=${encodeURIComponent(
      keyword
    )}&pageNum=1&pos=1&pageSize=6&site=iqiyi`;
    const res = await fetchWithTimeout(searchUrl, {
      headers: { Referer: 'https://www.iqiyi.com/' },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: {
        docinfos?: Array<{
          albumDocInfo?: {
            albumId?: number | string;
            albumTitle?: string;
            channel?: string;
            itemTotalNumber?: number;
            videoinfos?: Array<{
              tvId?: number | string;
              itemTitle?: string;
              subTitle?: string;
              timeLength?: number;
              isTrailer?: number | boolean;
            }>;
          };
        }>;
      };
    };

    const docs = json?.data?.docinfos || [];
    const albums = docs
      .map((d) => d.albumDocInfo)
      .filter((a): a is NonNullable<typeof a> => Boolean(a && a.albumId && a.albumTitle))
      .slice(0, 4);

    const results = await Promise.all(
      albums.map(async (album): Promise<ServerDanmakuAnime | null> => {
        const albumId = String(album.albumId);
        const title = stripHtmlTags(album.albumTitle || '');
        const channel = (album.channel || '').split(',')[0] || '影视';
        let episodes: ServerDanmakuEpisode[] = [];

        const initialInfos = (album.videoinfos || []).filter(
          (v) => v.tvId && !v.isTrailer
        );
        const expectedTotal = album.itemTotalNumber || initialInfos.length;

        if (expectedTotal > 1 || initialInfos.length === 0) {
          try {
            const listRes = await fetchWithTimeout(
              `https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=${encodeURIComponent(
                albumId
              )}&page=1&size=200`,
              { headers: { Referer: 'https://www.iqiyi.com/' } }
            );
            if (listRes.ok) {
              const listJson = (await listRes.json()) as {
                data?: {
                  epsodelist?: Array<{
                    tvId?: number | string;
                    order?: number;
                    name?: string;
                    subtitle?: string;
                    duration?: string;
                    isTrailer?: number;
                  }>;
                };
              };
              const list = (listJson?.data?.epsodelist || []).filter(
                (ep) => ep.tvId && ep.isTrailer !== 1
              );
              episodes = list.map((ep, idx) => {
                const dur = parseDurationToSeconds(ep.duration);
                const epNum = ep.order || idx + 1;
                const label = ep.subtitle || ep.name || `第${epNum}集`;
                return {
                  episodeId: `qiyi_${ep.tvId}_${dur}`,
                  episodeTitle: `第${epNum}集 ${label}`.trim(),
                };
              });
            }
          } catch {
            // 回退 search 返回的 videoinfos
          }
        }

        if (episodes.length === 0 && initialInfos.length > 0) {
          episodes = initialInfos.map((v, idx) => {
            const dur = parseDurationToSeconds(v.timeLength);
            const label = v.subTitle || v.itemTitle || `第${idx + 1}集`;
            return {
              episodeId: `qiyi_${v.tvId}_${dur}`,
              episodeTitle: initialInfos.length === 1 ? label : `第${idx + 1}集 ${label}`,
            };
          });
        }

        if (episodes.length === 0) return null;

        return {
          animeId: `qiyi_aid_${albumId}`,
          animeTitle: `${title} [爱奇艺]`,
          type: 'qiyi',
          typeDescription: `爱奇艺 · ${channel}`,
          episodeCount: episodes.length,
          episodes,
        };
      })
    );

    return results.filter((r): r is ServerDanmakuAnime => r !== null);
  } catch {
    return [];
  }
}

async function searchBilibili(keyword: string): Promise<ServerDanmakuAnime[]> {
  try {
    const biliHeaders = {
      Referer: 'https://search.bilibili.com/',
      Cookie: 'buvid3=00000000-0000-0000-0000-000000000000infoc;',
    };

    const [bangumiRes, ftRes] = await Promise.allSettled([
      fetchWithTimeout(
        `https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword=${encodeURIComponent(
          keyword
        )}`,
        { headers: biliHeaders }
      ),
      fetchWithTimeout(
        `https://api.bilibili.com/x/web-interface/search/type?search_type=media_ft&keyword=${encodeURIComponent(
          keyword
        )}`,
        { headers: biliHeaders }
      ),
    ]);

    const seasonItems: Array<{ seasonId: number; title: string; typeName: string }> = [];
    const seenSeasons = new Set<number>();

    for (const settled of [bangumiRes, ftRes]) {
      if (settled.status !== 'fulfilled' || !settled.value.ok) continue;
      try {
        const json = (await settled.value.json()) as {
          code?: number;
          data?: {
            result?: Array<{
              season_id?: number;
              title?: string;
              season_type_name?: string;
            }>;
          };
        };
        if (json?.code !== 0 || !Array.isArray(json?.data?.result)) continue;
        for (const item of json.data.result) {
          if (!item.season_id || seenSeasons.has(item.season_id)) continue;
          seenSeasons.add(item.season_id);
          seasonItems.push({
            seasonId: item.season_id,
            title: stripHtmlTags(item.title || ''),
            typeName: item.season_type_name || '影视',
          });
        }
      } catch {
        // ignore single search response error
      }
    }

    const topSeasons = seasonItems.slice(0, 4);
    const results = await Promise.all(
      topSeasons.map(async (s): Promise<ServerDanmakuAnime | null> => {
        try {
          const detailRes = await fetchWithTimeout(
            `https://api.bilibili.com/pgc/view/web/season?season_id=${s.seasonId}`,
            { headers: { Referer: 'https://www.bilibili.com/' } }
          );
          if (!detailRes.ok) return null;
          const detailJson = (await detailRes.json()) as {
            code?: number;
            result?: {
              title?: string;
              episodes?: Array<{
                cid?: number;
                title?: string;
                long_title?: string;
                badge?: string;
              }>;
            };
          };
          if (detailJson?.code !== 0 || !detailJson?.result?.episodes) return null;

          const episodes: ServerDanmakuEpisode[] = detailJson.result.episodes
            .filter((ep) => ep.cid && ep.badge !== '预告')
            .map((ep, idx) => {
              const titlePart = ep.title ? `第${ep.title}集` : `第${idx + 1}集`;
              const fullTitle = ep.long_title
                ? `${titlePart} ${ep.long_title}`
                : titlePart;
              return {
                episodeId: `bili_${ep.cid}`,
                episodeTitle: fullTitle.trim(),
              };
            });

          if (episodes.length === 0) return null;

          return {
            animeId: `bili_ss_${s.seasonId}`,
            animeTitle: `${detailJson.result.title || s.title} [哔哩哔哩]`,
            type: 'bilibili1',
            typeDescription: `哔哩哔哩 · ${s.typeName}`,
            episodeCount: episodes.length,
            episodes,
          };
        } catch {
          return null;
        }
      })
    );

    return results.filter((r): r is ServerDanmakuAnime => r !== null);
  } catch {
    return [];
  }
}

function collectQqSearchCids(
  node: unknown,
  out: Array<{ cid: string; title: string; typeName: string }>
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectQqSearchCids(item, out);
    return;
  }

  const obj = node as Record<string, unknown>;
  const doc = obj.doc as Record<string, unknown> | undefined;
  const videoInfo = obj.videoInfo as Record<string, unknown> | undefined;
  if (doc && typeof doc.id === 'string' && videoInfo && typeof videoInfo.title === 'string') {
    const cid = doc.id.trim();
    if (/^[a-z0-9]{10,20}$/i.test(cid)) {
      out.push({
        cid,
        title: stripHtmlTags(videoInfo.title),
        typeName:
          typeof videoInfo.typeName === 'string' ? videoInfo.typeName : '影视',
      });
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectQqSearchCids(val, out);
    }
  }
}

function collectQqEpisodes(
  node: unknown,
  out: Array<{ vid: string; title: string }>
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectQqEpisodes(item, out);
    return;
  }

  const obj = node as Record<string, unknown>;
  const vid = typeof obj.vid === 'string' ? obj.vid.trim() : '';
  const isTrailer = obj.is_trailer === '1' || obj.is_trailer === 1;
  if (vid && /^[a-z0-9]{8,20}$/i.test(vid) && !isTrailer) {
    const rawTitle =
      (typeof obj.title === 'string' && obj.title) ||
      (typeof obj.play_title === 'string' && obj.play_title) ||
      (typeof obj.union_title === 'string' && obj.union_title) ||
      '';
    if (rawTitle && !rawTitle.includes('预告') && !rawTitle.includes('花絮')) {
      out.push({ vid, title: rawTitle.trim() });
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectQqEpisodes(val, out);
    }
  }
}

async function searchQqVideo(keyword: string): Promise<ServerDanmakuAnime[]> {
  try {
    const res = await fetchWithTimeout(
      'https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch?vplatform=2',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          Origin: 'https://v.qq.com',
          Referer: 'https://v.qq.com/',
        },
        body: JSON.stringify({
          version: '24072901',
          clientType: 1,
          filterValue: '',
          uuid: '00000000-0000-0000-0000-000000000000',
          retry: 0,
          query: keyword,
          pagenum: 0,
          pagesize: 8,
          queryFrom: 0,
          searchDatakey: '',
          transInfo: '',
          isneedQc: true,
          preQid: '',
          sdkInfo: { isNewSdk: true },
        }),
      }
    );

    const cands: Array<{ cid: string; title: string; typeName: string }> = [];
    if (res.ok) {
      const json = (await res.json()) as unknown;
      collectQqSearchCids(json, cands);
    }

    const dedupedCids: Array<{ cid: string; title: string; typeName: string }> = [];
    const seenCid = new Set<string>();
    for (const c of cands) {
      if (!seenCid.has(c.cid)) {
        seenCid.add(c.cid);
        dedupedCids.push(c);
      }
    }

    const results = await Promise.all(
      dedupedCids.slice(0, 4).map(async (item): Promise<ServerDanmakuAnime | null> => {
        try {
          const epRes = await fetchWithTimeout(
            'https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData?video_appid=1200029&vplatform=2',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json;charset=UTF-8',
                Origin: 'https://v.qq.com',
                Referer: 'https://v.qq.com/',
              },
              body: JSON.stringify({
                page_params: {
                  req_from: 'web_mobile',
                  page_id: 'vsite_episode_list',
                  page_type: 'detail_operation',
                  id_type: '1',
                  cid: item.cid,
                  vid: '',
                  lid: '',
                  page_size: '100',
                },
                has_cache: 1,
              }),
            }
          );
          if (!epRes.ok) return null;
          const epJson = (await epRes.json()) as unknown;
          const rawEpisodes: Array<{ vid: string; title: string }> = [];
          collectQqEpisodes(epJson, rawEpisodes);

          const seenVid = new Set<string>();
          const episodes: ServerDanmakuEpisode[] = [];
          for (const ep of rawEpisodes) {
            if (seenVid.has(ep.vid)) continue;
            seenVid.add(ep.vid);
            const label = /^\d+$/.test(ep.title) ? `第${ep.title}集` : ep.title;
            episodes.push({
              episodeId: `qq_${ep.vid}`,
              episodeTitle: label,
            });
          }

          if (episodes.length === 0) return null;
          return {
            animeId: `qq_cid_${item.cid}`,
            animeTitle: `${item.title} [腾讯视频]`,
            type: 'qq',
            typeDescription: `腾讯视频 · ${item.typeName}`,
            episodeCount: episodes.length,
            episodes,
          };
        } catch {
          return null;
        }
      })
    );

    return results.filter((r): r is ServerDanmakuAnime => r !== null);
  } catch {
    return [];
  }
}

async function searchMgtv(keyword: string): Promise<ServerDanmakuAnime[]> {
  try {
    const res = await fetchWithTimeout(
      `https://mobileso.bz.mgtv.com/msite/search/v2?q=${encodeURIComponent(
        keyword
      )}&pc=6&pn=1&sort=-99`,
      { headers: { Referer: 'https://www.mgtv.com/' } }
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: {
        contents?: Array<{
          type?: string;
          data?: Array<{
            clipId?: string | number;
            cid?: string | number;
            title?: string;
            kind?: string;
          }>;
        }>;
      };
    };

    const mediaItems: Array<{ cid: string; title: string; kind: string }> = [];
    const seenCid = new Set<string>();
    for (const block of json?.data?.contents || []) {
      for (const item of block?.data || []) {
        const cid = String(item.clipId || item.cid || '').trim();
        const title = stripHtmlTags(item.title || '');
        if (!cid || !title || seenCid.has(cid)) continue;
        seenCid.add(cid);
        mediaItems.push({
          cid,
          title,
          kind: item.kind || '影视',
        });
      }
    }

    const results = await Promise.all(
      mediaItems.slice(0, 4).map(async (item): Promise<ServerDanmakuAnime | null> => {
        try {
          const epRes = await fetchWithTimeout(
            `https://pcweb.api.mgtv.com/episode/list?page=1&size=100&cid=${encodeURIComponent(
              item.cid
            )}`,
            { headers: { Referer: 'https://www.mgtv.com/' } }
          );
          if (!epRes.ok) return null;
          const epJson = (await epRes.json()) as {
            data?: {
              list?: Array<{
                video_id?: string | number;
                t1?: string;
                t2?: string;
                t3?: string;
                time?: string;
                corner?: Array<{ text?: string }>;
              }>;
            };
          };
          const list = epJson?.data?.list || [];
          const episodes: ServerDanmakuEpisode[] = list
            .filter((ep) => {
              if (!ep.video_id) return false;
              const isPreview = (ep.corner || []).some((c) =>
                (c.text || '').includes('预告')
              );
              return !isPreview;
            })
            .map((ep, idx) => {
              const dur = parseDurationToSeconds(ep.time);
              const rawTitle = ep.t3 || ep.t2 || ep.t1 || `第${idx + 1}集`;
              const title = /^\d+$/.test(rawTitle)
                ? `第${rawTitle}集`
                : rawTitle;
              return {
                episodeId: `imgo_${item.cid}_${ep.video_id}_${dur}`,
                episodeTitle: title,
              };
            });

          if (episodes.length === 0) return null;
          return {
            animeId: `imgo_cid_${item.cid}`,
            animeTitle: `${item.title} [芒果TV]`,
            type: 'imgo',
            typeDescription: `芒果TV · ${item.kind}`,
            episodeCount: episodes.length,
            episodes,
          };
        } catch {
          return null;
        }
      })
    );

    return results.filter((r): r is ServerDanmakuAnime => r !== null);
  } catch {
    return [];
  }
}

function scoreAnimeRelevance(
  anime: ServerDanmakuAnime,
  query: string,
  preferredPlatform?: string
): number {
  const cleanAnimeTitle = normalizeTitle(
    anime.animeTitle.replace(/\s*\[[^\]]+\]$/, '')
  );
  const cleanQuery = normalizeTitle(query);
  let score = 0;

  if (preferredPlatform && anime.type === preferredPlatform) {
    score += 500;
  }
  if (cleanAnimeTitle === cleanQuery) {
    score += 300;
  } else if (
    cleanAnimeTitle.startsWith(cleanQuery) ||
    cleanQuery.startsWith(cleanAnimeTitle)
  ) {
    score += 180;
  } else if (
    cleanAnimeTitle.includes(cleanQuery) ||
    cleanQuery.includes(cleanAnimeTitle)
  ) {
    score += 100;
  }

  // 更偏好集数完整的正片条目
  score += Math.min(anime.episodeCount, 50);
  return score;
}

export async function searchBuiltInEpisodes(
  keyword: string,
  preferredPlatform?: string
): Promise<ServerDanmakuAnime[]> {
  const trimmed = keyword.trim();
  if (!trimmed) return [];

  const runAll = async (q: string): Promise<ServerDanmakuAnime[]> => {
    const settled = await Promise.allSettled([
      searchIqiyi(q),
      searchBilibili(q),
      searchQqVideo(q),
      searchMgtv(q),
    ]);
    const combined: ServerDanmakuAnime[] = [];
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        combined.push(...s.value);
      }
    }
    return combined;
  };

  let allResults = await runAll(trimmed);
  if (allResults.length === 0) {
    const cleaned = cleanDanmakuSearchKeyword(trimmed);
    if (cleaned && cleaned !== trimmed) {
      allResults = await runAll(cleaned);
    }
  }

  return allResults.sort(
    (a, b) =>
      scoreAnimeRelevance(b, trimmed, preferredPlatform) -
      scoreAnimeRelevance(a, trimmed, preferredPlatform)
  );
}

/**
 * 解析形如 `双城之战 S1E3 @bilibili1` 或普通标题的文件名，用于自动弹幕匹配。
 */
export function parseMatchFileName(fileName: string): {
  title: string;
  season: number;
  episode: number;
  platform?: string;
} {
  let remaining = fileName.trim();
  let platform: string | undefined;

  const platformMatch = remaining.match(/@([a-zA-Z0-9_-]+)\s*$/);
  if (platformMatch) {
    platform = platformMatch[1];
    remaining = remaining.slice(0, platformMatch.index).trim();
  }

  let season = extractSeasonFromTitle(remaining);
  let episode = 1;

  const seMatch = remaining.match(/\bS(\d{1,2})E(\d{1,4})\b/i);
  if (seMatch) {
    season = parseInt(seMatch[1], 10);
    episode = parseInt(seMatch[2], 10);
    remaining = remaining.slice(0, seMatch.index).trim();
  } else {
    const extracted = extractEpisodeNumber(remaining);
    if (extracted !== null) {
      episode = extracted;
    }
  }

  return {
    title: remaining || fileName.trim(),
    season,
    episode,
    platform,
  };
}

export async function matchBuiltInEpisode(
  fileName: string
): Promise<ServerDanmakuMatchItem[]> {
  const { title, season, episode, platform } = parseMatchFileName(fileName);
  const candidates = await searchBuiltInEpisodes(title, platform);
  if (candidates.length === 0) return [];

  const selectFromAnime = (
    anime: ServerDanmakuAnime
  ): ServerDanmakuMatchItem | null => {
    if (anime.episodes.length === 0) return null;
    const matchedEp =
      anime.episodes.find(
        (ep) => extractEpisodeNumber(ep.episodeTitle) === episode
      ) ||
      anime.episodes[episode - 1] ||
      anime.episodes[0];
    if (!matchedEp) return null;
    return {
      episodeId: matchedEp.episodeId,
      animeId: anime.animeId,
      animeTitle: anime.animeTitle,
      episodeTitle: matchedEp.episodeTitle,
      type: anime.type,
      typeDescription: anime.typeDescription,
      shift: 0,
    };
  };

  // 先在匹配季数且同平台的候选中找，其次任意平台同季数，最后兜底最优候选
  const seasonFiltered = candidates.filter((c) => {
    const animeSeason = extractSeasonFromTitle(c.animeTitle);
    return season <= 1 || animeSeason === season || c.animeTitle.includes(String(season));
  });
  const pool = seasonFiltered.length > 0 ? seasonFiltered : candidates;

  const matches: ServerDanmakuMatchItem[] = [];
  for (const anime of pool.slice(0, 3)) {
    const matched = selectFromAnime(anime);
    if (matched) matches.push(matched);
  }
  return matches;
}

// ============================================================================
// 内置弹幕获取：按 episodeId 前缀分发抓取
// ============================================================================

function parseXmlComments(xmlText: string): ParsedDanmakuComment[] {
  const comments: ParsedDanmakuComment[] = [];
  const regex = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xmlText)) !== null) {
    const parts = match[1].split(',');
    if (parts.length < 4) continue;
    const time = parseFloat(parts[0]) || 0;
    const type = parseInt(parts[1], 10) || 1;
    const size = parseInt(parts[2], 10) || 25;
    const color = parseInt(parts[3], 10) || 16777215;
    const pool = parts.length > 4 ? parseInt(parts[4], 10) || 0 : 0;
    const text = match[2]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
      .trim();
    if (text) {
      comments.push({ time, type, size, color, pool, text });
    }
  }
  return comments;
}

async function fetchBilibiliComments(
  cid: string
): Promise<ParsedDanmakuComment[]> {
  const urls = [
    `https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`,
    `https://comment.bilibili.com/${encodeURIComponent(cid)}.xml`,
  ];

  for (const url of urls) {
    try {
      const res = await fetchWithTimeout(url, {
        headers: { Referer: 'https://www.bilibili.com/' },
      });
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) continue;

      let xmlText = '';
      if (bytes[0] === 0x3c) {
        xmlText = new TextDecoder('utf-8').decode(bytes);
      } else {
        let decompressed: Uint8Array;
        try {
          decompressed = pako.inflateRaw(bytes);
        } catch {
          decompressed = pako.inflate(bytes);
        }
        xmlText = new TextDecoder('utf-8').decode(decompressed);
      }
      const parsed = parseXmlComments(xmlText);
      if (parsed.length > 0) return parsed;
    } catch {
      continue;
    }
  }
  return [];
}

async function fetchQqComments(vid: string): Promise<ParsedDanmakuComment[]> {
  try {
    const baseRes = await fetchWithTimeout(
      `https://dm.video.qq.com/barrage/base/${encodeURIComponent(vid)}`,
      { headers: { Referer: 'https://v.qq.com/' } }
    );
    if (!baseRes.ok) return [];
    const baseJson = (await baseRes.json()) as {
      segment_index?: Record<
        string,
        { segment_name?: string; start_time?: number }
      >;
    };

    const segments = Object.values(baseJson?.segment_index || {})
      .filter((seg) => Boolean(seg?.segment_name))
      .sort((a, b) => (a.start_time || 0) - (b.start_time || 0))
      .slice(0, 80);

    const chunkResults = await runWithConcurrency(segments, 6, async (seg) => {
      try {
        const segRes = await fetchWithTimeout(
          `https://dm.video.qq.com/barrage/segment/${encodeURIComponent(vid)}/${
            seg.segment_name
          }`,
          { headers: { Referer: 'https://v.qq.com/' } }
        );
        if (!segRes.ok) return [] as ParsedDanmakuComment[];
        const segJson = (await segRes.json()) as {
          barrage_list?: Array<{
            time_offset?: string | number;
            content?: string;
            content_style?: string;
          }>;
        };
        const out: ParsedDanmakuComment[] = [];
        for (const item of segJson?.barrage_list || []) {
          if (!item.content) continue;
          const time = Number(item.time_offset || 0) / 1000;
          let color = 16777215;
          let type = 1;
          if (item.content_style) {
            try {
              const style = JSON.parse(item.content_style) as {
                color?: string;
                position?: number;
              };
              if (style.color) color = parseHexColor(style.color);
              if (style.position === 1) type = 5;
              else if (style.position === 2) type = 4;
            } catch {
              // ignore invalid style json
            }
          }
          out.push({ time, type, color, text: item.content });
        }
        return out;
      } catch {
        return [] as ParsedDanmakuComment[];
      }
    });

    return chunkResults.flat();
  } catch {
    return [];
  }
}

function parseIqiyiXmlBullets(xmlText: string): ParsedDanmakuComment[] {
  const comments: ParsedDanmakuComment[] = [];
  const blockRegex = /<bulletInfo>([\s\S]*?)<\/bulletInfo>/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRegex.exec(xmlText)) !== null) {
    const block = blockMatch[1];
    const contentMatch = block.match(/<content>([\s\S]*?)<\/content>/);
    const timeMatch = block.match(/<showTime>([^<]+)<\/showTime>/);
    if (!contentMatch || !timeMatch) continue;
    const text = contentMatch[1].trim();
    if (!text) continue;

    const colorMatch = block.match(/<color>([^<]+)<\/color>/);
    const positionMatch = block.match(/<position>([^<]+)<\/position>/);
    const pos = positionMatch ? parseInt(positionMatch[1], 10) : 0;
    const type = pos === 1 ? 5 : pos === 2 ? 4 : 1;

    comments.push({
      time: parseFloat(timeMatch[1]) || 0,
      type,
      color: parseHexColor(colorMatch?.[1]),
      text,
    });
  }
  return comments;
}

async function fetchIqiyiComments(
  tvId: string,
  durationSec: number
): Promise<ParsedDanmakuComment[]> {
  if (!/^\d{4,}$/.test(tvId)) return [];
  const dir1 = tvId.slice(-4, -2);
  const dir2 = tvId.slice(-2);
  const totalPages =
    durationSec > 0 ? Math.min(40, Math.max(1, Math.ceil(durationSec / 300))) : 24;

  const comments: ParsedDanmakuComment[] = [];
  let consecutiveEmpty = 0;

  for (let start = 1; start <= totalPages; start += 5) {
    const pages = Array.from(
      { length: Math.min(5, totalPages - start + 1) },
      (_, idx) => start + idx
    );
    const batch = await Promise.all(
      pages.map(async (page) => {
        try {
          const url = `https://cmts.iqiyi.com/bullet/${dir1}/${dir2}/${tvId}_300_${page}.z`;
          const res = await fetchWithTimeout(url, {
            headers: { Referer: 'https://www.iqiyi.com/' },
          });
          if (!res.ok) return null;
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length === 0) return [];
          let decompressed: Uint8Array;
          try {
            decompressed = pako.inflate(bytes);
          } catch {
            try {
              decompressed = pako.ungzip(bytes);
            } catch {
              decompressed = pako.inflateRaw(bytes);
            }
          }
          const xmlText = new TextDecoder('utf-8').decode(decompressed);
          return parseIqiyiXmlBullets(xmlText);
        } catch {
          return null;
        }
      })
    );

    let batchHasData = false;
    for (const item of batch) {
      if (item && item.length > 0) {
        batchHasData = true;
        comments.push(...item);
      }
    }

    if (!batchHasData && durationSec === 0) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= 2) break;
    } else {
      consecutiveEmpty = 0;
    }
  }

  return comments;
}

async function fetchMgtvComments(
  cid: string,
  vid: string,
  durationSec: number
): Promise<ParsedDanmakuComment[]> {
  const totalMinutes =
    durationSec > 0 ? Math.min(180, Math.max(1, Math.ceil(durationSec / 60))) : 60;
  const comments: ParsedDanmakuComment[] = [];
  let consecutiveEmpty = 0;

  for (let start = 0; start < totalMinutes; start += 6) {
    const minutes = Array.from(
      { length: Math.min(6, totalMinutes - start) },
      (_, idx) => start + idx
    );
    const batch = await Promise.all(
      minutes.map(async (minute) => {
        try {
          const url = `https://galaxy.bz.mgtv.com/rdbarrage?version=2.0.0&vid=${encodeURIComponent(
            vid
          )}&cid=${encodeURIComponent(cid)}&time=${minute * 60000}`;
          const res = await fetchWithTimeout(url, {
            headers: { Referer: 'https://www.mgtv.com/' },
          });
          if (!res.ok) return [] as ParsedDanmakuComment[];
          const json = (await res.json()) as {
            data?: {
              items?: Array<{
                time?: number;
                content?: string;
                type?: number;
                v2_color?: { color_left?: string };
              }>;
            };
          };
          const out: ParsedDanmakuComment[] = [];
          for (const item of json?.data?.items || []) {
            if (!item.content) continue;
            out.push({
              time: Number(item.time || 0) / 1000,
              type: item.type === 1 ? 5 : item.type === 2 ? 4 : 1,
              color: parseHexColor(item.v2_color?.color_left),
              text: item.content,
            });
          }
          return out;
        } catch {
          return [] as ParsedDanmakuComment[];
        }
      })
    );

    const added = batch.flat();
    if (added.length > 0) {
      comments.push(...added);
      consecutiveEmpty = 0;
    } else if (durationSec === 0) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= 3) break;
    }
  }

  return comments;
}

export async function getBuiltInComments(
  episodeId: string
): Promise<ParsedDanmakuComment[]> {
  const id = episodeId.trim();
  if (!id) return [];

  if (id.startsWith('bili_')) {
    const cid = id.slice('bili_'.length);
    return fetchBilibiliComments(cid);
  }
  if (id.startsWith('qq_')) {
    const vid = id.slice('qq_'.length);
    return fetchQqComments(vid);
  }
  if (id.startsWith('qiyi_')) {
    const [, tvId = '', durStr = '0'] = id.split('_');
    return fetchIqiyiComments(tvId, parseInt(durStr, 10) || 0);
  }
  if (id.startsWith('imgo_')) {
    const [, cid = '', vid = '', durStr = '0'] = id.split('_');
    return fetchMgtvComments(cid, vid, parseInt(durStr, 10) || 0);
  }

  return [];
}
