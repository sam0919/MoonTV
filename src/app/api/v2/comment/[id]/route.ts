import { NextRequest, NextResponse } from 'next/server';

import {
  getBuiltInComments,
  proxyExternalDanmakuRequest,
  resolveExternalDanmakuBaseUrl,
  serializeCommentsToJson,
  serializeCommentsToXml,
} from '@/lib/danmaku.server';

export const runtime = 'edge';

function buildCommentCacheHeaders(isCustomApi: boolean): Record<string, string> {
  if (isCustomApi) {
    return {
      'Cache-Control': 'private, max-age=1800',
      'CDN-Cache-Control': 'no-store',
      'Vercel-CDN-Cache-Control': 'no-store',
      'Netlify-Vary': 'query',
    };
  }
  return {
    'Cache-Control': 'public, max-age=1800, s-maxage=1800',
    'CDN-Cache-Control': 'public, s-maxage=1800',
    'Vercel-CDN-Cache-Control': 'public, s-maxage=1800',
    'Netlify-Vary': 'query',
  };
}

export async function GET(
  request: NextRequest,
  context: { params: { id: string } }
) {
  const episodeId = decodeURIComponent(context.params?.id || '').trim();
  const { searchParams } = new URL(request.url);
  const format = searchParams.get('format') === 'json' ? 'json' : 'xml';
  const customApi = searchParams.get('api');
  const cacheHeaders = buildCommentCacheHeaders(Boolean(customApi?.trim()));

  if (!episodeId) {
    return NextResponse.json({ error: '缺少弹幕 ID' }, { status: 400 });
  }

  const externalBase = await resolveExternalDanmakuBaseUrl(customApi);
  if (externalBase) {
    const proxied = await proxyExternalDanmakuRequest(
      externalBase,
      `/api/v2/comment/${encodeURIComponent(episodeId)}?format=${format}`
    );
    if (proxied) {
      if (format === 'json') {
        const data = await proxied.json();
        return NextResponse.json(data, { headers: cacheHeaders });
      }
      const xml = await proxied.text();
      return new NextResponse(xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          ...cacheHeaders,
        },
      });
    }
  }

  try {
    const comments = await getBuiltInComments(episodeId);
    if (format === 'json') {
      return NextResponse.json(serializeCommentsToJson(comments), {
        headers: cacheHeaders,
      });
    }

    const xml = serializeCommentsToXml(comments);
    return new NextResponse(xml, {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        ...cacheHeaders,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message || '获取弹幕失败' },
      { status: 500 }
    );
  }
}
