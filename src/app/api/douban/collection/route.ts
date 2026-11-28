import { NextResponse } from 'next/server';

import { getCacheTime } from '@/lib/config';
import { DoubanItem, DoubanResult } from '@/lib/types';

interface DoubanCollectionItem {
  id: string;
  title: string;
  card_subtitle?: string;
  cover_url?: string;
  pic?: { large?: string; normal?: string };
  rating?: { value?: number } | null;
}

interface DoubanCollectionApiResponse {
  total?: number;
  subject_collection_items?: DoubanCollectionItem[];
}

export const runtime = 'edge';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  const id = searchParams.get('id')?.trim() || '';
  const start = parseInt(searchParams.get('start') || '0', 10);
  const limit = parseInt(searchParams.get('limit') || '25', 10);

  if (!id || !/^[a-zA-Z0-9_]+$/.test(id)) {
    return NextResponse.json(
      { error: '缺少或非法的榜单 id 参数' },
      { status: 400 }
    );
  }

  if (Number.isNaN(start) || start < 0) {
    return NextResponse.json(
      { error: 'start 不能小于 0' },
      { status: 400 }
    );
  }

  if (Number.isNaN(limit) || limit < 1 || limit > 100) {
    return NextResponse.json(
      { error: 'limit 必须在 1-100 之间' },
      { status: 400 }
    );
  }

  const encodedId = encodeURIComponent(id);
  const target = `https://m.douban.com/rexxar/api/v2/subject_collection/${encodedId}/items?start=${start}&count=${limit}&for_mobile=1`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const upstreamResponse = await fetch(target, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        Referer: `https://m.douban.com/subject_collection/${encodedId}`,
        Accept: 'application/json, text/plain, */*',
      },
    });
    clearTimeout(timeoutId);

    if (!upstreamResponse.ok) {
      throw new Error(`HTTP error! Status: ${upstreamResponse.status}`);
    }

    const doubanData =
      (await upstreamResponse.json()) as DoubanCollectionApiResponse;

    const list: DoubanItem[] = (doubanData.subject_collection_items || []).map(
      (item) => ({
        id: String(item.id),
        title: item.title,
        poster: item.cover_url || item.pic?.large || item.pic?.normal || '',
        rate: item.rating?.value ? item.rating.value.toFixed(1) : '',
        year: item.card_subtitle?.match(/(\d{4})/)?.[1] || '',
      })
    );

    const response: DoubanResult = {
      code: 200,
      message: '获取成功',
      list,
    };

    const cacheTime = await getCacheTime();
    return NextResponse.json(response, {
      headers: {
        'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
        'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Netlify-Vary': 'query',
      },
    });
  } catch (error) {
    clearTimeout(timeoutId);
    return NextResponse.json(
      { error: '获取豆瓣榜单失败', details: (error as Error).message },
      { status: 500 }
    );
  }
}
