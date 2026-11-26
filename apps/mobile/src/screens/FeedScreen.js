'use strict';

import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator } from 'react-native';
import { getFeed, offFeedPoll } from '../engine';
import { Card, Empty } from '../components';

const REFRESH_INTERVAL_MS = 60_000;

export default function FeedScreen({ styles }) {
  const [items, setItems] = useState([]);
  const [sources, setSources] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  // 只读内存快照，不触发引擎的 ensureFresh，避免和首轮主动 poll 抢并发锁。
  const paint = useCallback(() => {
    const feed = getFeed();
    const status = feed.status();
    setItems(feed.snapshot(100));
    setSources(status.sources || []);
    setLoaded(true);
    return status;
  }, []);

  const onPoll = useCallback(() => { paint(); }, [paint]);

  useEffect(() => {
    const feed = getFeed(onPoll);
    paint();

    // 第一次打开没有缓存时，主动抓一轮，别让用户对着空屏等后台轮询。
    if (feed.status().itemCount === 0) {
      setLoading(true);
      feed.poll().finally(() => {
        paint();
        setLoading(false);
      });
    }

    // 前台每分钟触发一次新鲜度检查；抓完后 onPoll 会回调 paint 自动回填。
    const timer = setInterval(() => feed.list({ limit: 100 }), REFRESH_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      offFeedPoll(onPoll);
    };
  }, [onPoll, paint]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      await getFeed().poll();
      paint();
    } finally {
      setLoading(false);
    }
  }, [paint]);

  const okCount = sources.filter((s) => s.ok).length;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>快讯</Text>
        <Text style={styles.subtitle}>
          {loaded
            ? loading
              ? '正在联网获取…'
              : `跨源去重 · ${okCount}/${sources.length} 个源正常`
            : '正在加载…'}
        </Text>
      </View>
      <FlatList
        style={styles.list}
        data={items}
        keyExtractor={(it) => it.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={refresh} tintColor="#2563eb" />}
        renderItem={({ item }) => (
          <Card style={styles.card}>
            <Text style={styles.meta}>{item.time} · {item.sourceName}{item.dupCount > 1 ? ` · ${item.dupCount} 源同报` : ''}</Text>
            <Text style={[styles.name, { marginTop: 4 }]}>{item.title}</Text>
            {!!item.content && item.content !== item.title && (
              <Text style={[styles.meta, { marginTop: 6 }]} numberOfLines={4}>{item.content}</Text>
            )}
          </Card>
        )}
        ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text="暂无快讯" />}
      />
    </View>
  );
}
