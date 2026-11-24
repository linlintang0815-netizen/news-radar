'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import { getSector } from '../engine';
import { Card, ChangeText, Chip, Empty } from '../components';

const KINDS = [
  { key: 'concept', label: '概念' },
  { key: 'industry', label: '行业' },
  { key: 'style', label: '风格' },
  { key: 'area', label: '地区' },
];

export default function SectorScreen({ styles }) {
  const [kind, setKind] = useState('concept');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(null);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const engine = getSector();
      const poll = await engine.poll({ force });
      const res = await engine.list({ kind, limit: 200 });
      const list = (res.tab && res.tab.rows) || [];
      setRows(list);
      setAt(res.tab && res.tab.at ? new Date(res.tab.at).toLocaleString('zh-CN') : null);
      setLoaded(true);
      if (!res.ok && poll && poll.code === 'BUSY') {
        // 正在轮询，稍后下拉刷新即可
      }
    } finally {
      setLoading(false);
    }
  }, [kind]);

  React.useEffect(() => {
    load(false);
  }, [load]);

  const filtered = query.trim()
    ? rows.filter((r) => (r.name || '').includes(query.trim()) || (r.leadingName || '').includes(query.trim()))
    : rows;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>板块 · 题材</Text>
        <Text style={styles.subtitle}>{at ? `更新于 ${at}` : '端侧直连腾讯板块字典'}</Text>
        <View style={styles.chipRow}>
          {KINDS.map((k) => (
            <Chip key={k.key} label={k.label} active={kind === k.key} styles={styles} onPress={() => setKind(k.key)} />
          ))}
        </View>
        <View style={styles.searchRow}>
          <TextInput style={styles.searchInput} placeholder="筛选板块 / 领涨股" value={query} onChangeText={setQuery} />
          <TouchableOpacity style={styles.button} onPress={() => load(true)}><Text style={styles.buttonText}>刷新</Text></TouchableOpacity>
        </View>
      </View>
      <FlatList
        style={styles.list}
        data={filtered}
        keyExtractor={(it) => it.sectorId}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => load(true)} tintColor="#2563eb" />}
        renderItem={({ item }) => (
          <Card style={styles.card}>
            <View style={styles.row}>
              <Text style={styles.name}>{item.rank}. {item.name}</Text>
              <ChangeText value={item.changePct} style={styles.num} />
            </View>
            <Text style={styles.meta}>
              领涨 {item.leadingName || '—'} {Number.isFinite(item.leadingChangePct) ? `(${item.leadingChangePct > 0 ? '+' : ''}${item.leadingChangePct}%)` : ''}
              {Number.isFinite(item.mainNetInflow) ? ` · 主力 ${(item.mainNetInflow / 1e8).toFixed(2)}亿` : ' · 主力 —'}
            </Text>
          </Card>
        )}
        ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text={loaded ? '没有匹配的板块' : '正在加载板块…'} />}
      />
    </View>
  );
}
