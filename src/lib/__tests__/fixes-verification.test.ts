import {
  getDanmakuApiBaseUrl,
  getDanmakuBySelectedAnime,
} from '../danmaku.client';
import {
  cleanDanmakuSearchKeyword,
  parseMatchFileName,
  sanitizeXmlText,
  serializeCommentsToJson,
  serializeCommentsToXml,
} from '../danmaku.server';
import { getDoubanCollection } from '../douban.client';
import { validateMediaUrl } from '../url-guard';
import { processImageUrl } from '../utils';

jest.mock('../config', () => ({
  getConfig: jest.fn(),
}));

describe('问题 1：豆瓣图片默认服务端代理与 URL 校验', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).RUNTIME_CONFIG;
  });

  it('默认将豆瓣图片转换为站内 /api/image-proxy 代理地址', () => {
    const raw = 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg';
    expect(processImageUrl(raw)).toBe(
      `/api/image-proxy?url=${encodeURIComponent(raw)}`
    );
  });

  it('http 外链走站内代理，Bangumi 图片保持原样，不重复嵌套代理', () => {
    const httpImg = 'http://example.com/poster.jpg';
    const proxied = processImageUrl(httpImg);
    expect(proxied).toBe(`/api/image-proxy?url=${encodeURIComponent(httpImg)}`);
    expect(processImageUrl(proxied)).toBe(proxied);

    const bgmImg = 'https://lain.bgm.tv/pic/cover/l/12/34/5678.jpg';
    expect(processImageUrl(bgmImg)).toBe(bgmImg);
  });

  it('未设置 M3U8_PROXY_ALLOW_HOSTS 时允许豆瓣与公开图片域名，拦截内网地址', () => {
    const originalAllow = process.env.M3U8_PROXY_ALLOW_HOSTS;
    delete process.env.M3U8_PROXY_ALLOW_HOSTS;

    try {
      expect(
        validateMediaUrl('https://img9.doubanio.com/view/photo/l/p1.jpg').ok
      ).toBe(true);
      expect(validateMediaUrl('http://example.com/cover.jpg').ok).toBe(true);
      expect(validateMediaUrl('http://127.0.0.1:8080/a.jpg').ok).toBe(false);
      expect(validateMediaUrl('http://169.254.169.254/latest').ok).toBe(false);
    } finally {
      if (originalAllow !== undefined) {
        process.env.M3U8_PROXY_ALLOW_HOSTS = originalAllow;
      }
    }
  });
});

describe('问题 2：榜单数据通过站内后端路由获取', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).RUNTIME_CONFIG;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('默认 direct 模式调用 /api/douban/collection 获取榜单数据', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 200,
        message: '获取成功',
        list: [
          {
            id: '1292052',
            title: '肖申克的救赎',
            poster: 'https://img3.doubanio.com/p480747492.jpg',
            rate: '9.7',
            year: '1994',
          },
        ],
      }),
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    const result = await getDoubanCollection('movie_top250', 0, 25);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/douban/collection?id=movie_top250&start=0&limit=25'
    );
    expect(result.code).toBe(200);
    expect(result.list).toHaveLength(1);
    expect(result.list[0].title).toBe('肖申克的救赎');
  });
});

describe('问题 3：内置弹幕服务解析、格式化与客户端配置', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).RUNTIME_CONFIG;
  });

  it('正确过滤 XML 非法控制字符并转义特殊字符', () => {
    const raw = '测试\u0000<&>"\'弹幕';
    expect(sanitizeXmlText(raw)).toBe('测试&lt;&amp;&gt;&quot;&apos;弹幕');

    const xml = serializeCommentsToXml([
      { time: 12.345, type: 1, color: 16777215, text: 'hello <world> & \u0007!' },
    ]);
    expect(xml).toContain('<d p="12.35,1,25,16777215,0,0,0,0">hello &lt;world&gt; &amp; !</d>');

    const json = serializeCommentsToJson([
      { time: 5, type: 5, color: 0xff0000, text: '顶置弹幕' },
    ]);
    expect(json.count).toBe(1);
    expect(json.comments[0]).toMatchObject({
      p: '5.00,5,16711680,[moontv]',
      m: '顶置弹幕',
      t: 5,
    });
  });

  it('正确解析自动弹幕匹配文件名与清洗关键词', () => {
    expect(parseMatchFileName('双城之战 第二季 S2E4 @bilibili1')).toEqual({
      title: '双城之战 第二季',
      season: 2,
      episode: 4,
      platform: 'bilibili1',
    });

    expect(cleanDanmakuSearchKeyword('沙丘2 (2024) [4K中字] HD')).toBe('沙丘2');
  });

  it('正确读取并规范化弹幕接口地址及带字符串 ID 的弹幕 URL', async () => {
    localStorage.setItem('danmakuApiBaseUrl', 'https://danmu.example.com///');
    expect(getDanmakuApiBaseUrl()).toBe('https://danmu.example.com');

    const urlWithCustom = await getDanmakuBySelectedAnime(
      {
        animeId: 'bili_ss_123',
        animeTitle: '测试番剧',
        type: 'bilibili1',
        typeDescription: '哔哩哔哩',
        episodeCount: 1,
        episodes: [{ episodeId: 'bili_998877', episodeTitle: '第1集' }],
      },
      1,
      'xml'
    );
    expect(urlWithCustom).toBe(
      '/api/v2/comment/bili_998877?format=xml&api=https%3A%2F%2Fdanmu.example.com'
    );

    localStorage.removeItem('danmakuApiBaseUrl');
    const builtInUrl = await getDanmakuBySelectedAnime(
      {
        animeId: 'imgo_cid_1',
        animeTitle: '测试综艺',
        type: 'imgo',
        typeDescription: '芒果TV',
        episodeCount: 1,
        episodes: [{ episodeId: 'imgo_1_2_3600', episodeTitle: '第1期' }],
      },
      1,
      'xml'
    );
    expect(builtInUrl).toBe('/api/v2/comment/imgo_1_2_3600?format=xml');
  });
});
