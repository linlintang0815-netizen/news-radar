'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import { getHotpool } from '../engine';
import { Card, ChangeText, Chip, Empty } from '../components';

const TABS = [
  { key: 'pool', label: '涨停池' },
  { key: 'billboard', label: '龙虎榜' },
  { key: 'sentiment', label: '情绪' },
];

export default function HotpoolScreen({ styles }) {
  const [tab, setTab] = useState('pool');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const hot = getHotpool();
      await hot.poll({ force: true });
      setData(hot.list({}));
      setLoaded(true);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    load();
  }, [load]);

  const payload = (data && data.payload) || {};
  let items = [];
  if (tab === 'pool') items = payload.pool || [];
  if (tab === 'billboard') items = payload.billboard || [];
  if (tab === 'sentiment') items = [];

  const q = query.trim();
  if (q) items = items.filter((r) => (r.name || '').includes(q) || String(r.code || '').includes(q));

  const renderPool = ({ item }) => (
    <Card style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.name}>{item.name || item.code}</Text>
        <ChangeText value={item.changePct} style={styles.num} />
      </View>
      <Text style={styles.meta}>
        {item.code || ''}{item.stat ? ` · ${item.stat}` : ''}
        {item.reason ? ` · ${item.reason}` : ''}
      </Text>
    </Card>
  );

  const renderSentiment = () => {
    const s = payload.sentiment || {};
    const report = s.report || s;
    const rows = [
      ['涨停', report.limitUp],
      ['跌停', report.limitDown],
      ['炸板', report.broken],
      ['连板高度', report.maxBoard],
      ['上涨', report.upCount ?? report.up],
      ['下跌', report.downCount ?? report.down],
      ['评分', report.score],
      ['温度', report.tier?.label || report.tier],
    ];
    return (
      <Card style={styles.card}>
        {rows.filter(([, v]) => v != null).map(([k, v]) => (
          <View key={String(k)} style={[styles.row, { paddingVertical: 4 }]}>
            <Text style={styles.meta}>{k}</Text>
            <Text style={styles.num}>{String(v)}</Text>
          </View>
        ))}
        {rows.every(([, v]) => v == null) && <Empty text="情绪数据暂不可用" />}
      </Card>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>热点池</Text>
        <Text style={styles.subtitle}>
          {payload.poolDate ? `${payload.poolDate} · 涨停 ${payload.counts?.limitUp ?? '—'} / 龙虎榜 ${payload.counts?.billboard ?? '—'}` : '涨停池 / 龙虎榜 / 热榜'}
        </Text>
        <View style={styles.chipRow}>
          {TABS.map((t) => (
            <Chip key={t.key} label={t.label} active={tab === t.key} styles={styles} onPress={() => setTab(t.key)} />
          ))}
        </View>
        {tab !== 'sentiment' && (
          <View style={styles.searchRow}>
            <TextInput style={styles.searchInput} placeholder="筛选名称 / 代码" value={query} onChangeText={setQuery} />
            <TouchableOpacity style={styles.button} onPress={load}><Text style={styles.buttonText}>刷新</Text></TouchableOpacity>
          </View>
        )}
      </View>
      {tab === 'sentiment' ? (
        <FlatList
          style={styles.list}
          data={[0]}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
          renderItem={renderSentiment}
        />
      ) : (
        <FlatList
          style={styles.list}
          data={items}
          keyExtractor={(it, i) => `${it.code || it.securityCode || i}`}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
          renderItem={renderPool}
          ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text={loaded ? '暂无数据' : '正在加载…'} />}
        />
      )}
    </View>
  );
}
