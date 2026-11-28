import { NextRequest, NextResponse } from 'next/server';

import {
  getBuiltInComments,
  proxyExternalDanmakuRequest,
  resolveExternalDanmakuBaseUrl,
  serializeCommentsToJson,
  serializeCommentsToXml,
} from '@/lib/danmaku.server';

export const runtime = 'edge';

export async function GET(
  request: NextRequest,
  context: { params: { id: string } }
) {
  const episodeId = decodeURIComponent(context.params?.id || '').trim();
  const { searchParams } = new URL(request.url);
  const format = searchParams.get('format') === 'json' ? 'json' : 'xml';
  const customApi = searchParams.get('api');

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
        return NextResponse.json(data, {
          headers: { 'Cache-Control': 'public, max-age=1800' },
        });
      }
      const xml = await proxied.text();
      return new NextResponse(xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': 'public, max-age=1800',
        },
      });
    }
  }

  try {
    const comments = await getBuiltInComments(episodeId);
    if (format === 'json') {
      return NextResponse.json(serializeCommentsToJson(comments), {
        headers: {
          'Cache-Control': 'public, max-age=1800',
        },
      });
    }

    const xml = serializeCommentsToXml(comments);
    return new NextResponse(xml, {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=1800',
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message || '获取弹幕失败' },
      { status: 500 }
    );
  }
}
