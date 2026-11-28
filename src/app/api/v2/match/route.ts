import { NextRequest, NextResponse } from 'next/server';

import {
  matchBuiltInEpisode,
  proxyExternalDanmakuRequest,
  resolveExternalDanmakuBaseUrl,
} from '@/lib/danmaku.server';

export const runtime = 'edge';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'Netlify-Vary': 'query',
};

export async function POST(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const customApi = searchParams.get('api');

  let body: { fileName?: string };
  try {
    body = (await request.json()) as { fileName?: string };
  } catch {
    return NextResponse.json(
      { errorCode: 400, success: false, errorMessage: '无效的请求体', matches: [] },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const fileName = body?.fileName?.trim() || '';
  if (!fileName) {
    return NextResponse.json(
      { errorCode: 400, success: false, errorMessage: 'fileName 不能为空', matches: [] },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const externalBase = await resolveExternalDanmakuBaseUrl(customApi);
  if (externalBase) {
    const proxied = await proxyExternalDanmakuRequest(
      externalBase,
      '/api/v2/match',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName }),
      }
    );
    if (proxied) {
      const data = await proxied.json();
      return NextResponse.json(data, { headers: NO_STORE_HEADERS });
    }
  }

  try {
    const matches = await matchBuiltInEpisode(fileName);
    return NextResponse.json(
      {
        errorCode: 0,
        success: true,
        errorMessage: '',
        isMatched: matches.length > 0,
        matches,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        errorCode: 500,
        success: false,
        errorMessage: (error as Error).message || '弹幕匹配失败',
        isMatched: false,
        matches: [],
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
