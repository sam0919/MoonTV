import { NextRequest, NextResponse } from 'next/server';

import {
  proxyExternalDanmakuRequest,
  resolveExternalDanmakuBaseUrl,
  searchBuiltInEpisodes,
} from '@/lib/danmaku.server';

export const runtime = 'edge';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const anime = searchParams.get('anime')?.trim() || '';
  const episode = searchParams.get('episode')?.trim() || '';
  const customApi = searchParams.get('api');

  if (!anime) {
    return NextResponse.json(
      { errorCode: 400, success: false, errorMessage: '缺少 anime 参数', animes: [] },
      { status: 400 }
    );
  }

  const externalBase = await resolveExternalDanmakuBaseUrl(customApi);
  if (externalBase) {
    const forwardParams = new URLSearchParams({ anime });
    if (episode) forwardParams.set('episode', episode);
    const proxied = await proxyExternalDanmakuRequest(
      externalBase,
      `/api/v2/search/episodes?${forwardParams.toString()}`
    );
    if (proxied) {
      const data = await proxied.json();
      return NextResponse.json(data);
    }
  }

  try {
    const animes = await searchBuiltInEpisodes(anime);
    return NextResponse.json(
      {
        errorCode: 0,
        success: true,
        errorMessage: '',
        animes,
      },
      {
        headers: {
          'Cache-Control': 'public, max-age=300',
        },
      }
    );
  } catch (error) {
    return NextResponse.json(
      {
        errorCode: 500,
        success: false,
        errorMessage: (error as Error).message || '搜索弹幕源失败',
        animes: [],
      },
      { status: 500 }
    );
  }
}
