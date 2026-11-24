'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator } from 'react-native';
import { getFeed } from '../engine';
import { Card, Empty } from '../components';

export default function FeedScreen({ styles }) {
  const [items, setItems] = useState([]);
  const [sources, setSources] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const feed = getFeed();
      if (force) await feed.poll();
      const payload = feed.list({ limit: 100 });
      setItems(payload.items || []);
      setSources(payload.sources || []);
      setLoaded(true);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    load(false);
  }, [load]);

  const okCount = sources.filter((s) => s.ok).length;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>快讯</Text>
        <Text style={styles.subtitle}>{loaded ? `跨源去重 · ${okCount}/${sources.length} 个源正常` : '正在加载…'}</Text>
      </View>
      <FlatList
        style={styles.list}
        data={items}
        keyExtractor={(it) => it.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => load(true)} tintColor="#2563eb" />}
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
