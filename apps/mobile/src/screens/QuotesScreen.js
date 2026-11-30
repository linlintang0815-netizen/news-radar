'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetchQuotes, searchCodes } from '../engine';
import { Card, ChangeText, Chip, Empty } from '../components';

const DEFAULT_CODES = ['sh600000', 'sz000001', 'sz300750', 'hk00700'];
const WATCH_KEY = 'nr:watchlist';

const SORTS = [
  { key: 'custom', label: '自选顺序' },
  { key: 'up', label: '涨幅' },
  { key: 'down', label: '跌幅' },
  { key: 'name', label: '名称' },
];

function marketTag(key) {
  const m = /^(sh|sz|bj|hk|us)/i.exec(String(key || ''));
  if (!m) return '';
  return ({ sh: '沪', sz: '深', bj: '京', hk: '港', us: '美' })[m[1].toLowerCase()] || '';
}

export default function QuotesScreen({ styles }) {
  const [codes, setCodes] = useState(DEFAULT_CODES);
  const [quotes, setQuotes] = useState([]);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [sort, setSort] = useState('custom');
  const [managing, setManaging] = useState(false);

  React.useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(WATCH_KEY);
        if (raw) {
          const list = JSON.parse(raw);
          if (Array.isArray(list) && list.length) setCodes(list);
        }
      } catch { /* ignore */ }
    })();
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const entries = codes.map((key) => {
        const m = /^(sh|sz|bj|hk|us)(.+)$/i.exec(key);
        return m ? { key, market: m[1].toLowerCase(), code: m[2] } : { key };
      });
      const r = await fetchQuotes(entries, 8000);
      setQuotes(r.quotes || []);
      setError(r.ok ? null : r.error);
    } finally {
      setLoading(false);
    }
  }, [codes]);

  React.useEffect(() => {
    load();
  }, [load]);

  const doSearch = () => {
    const q = query.trim();
    if (!q) return setHits([]);
    setHits(searchCodes(q, 20).items || []);
  };

  const persist = async (list) => {
    setCodes(list);
    try { await AsyncStorage.setItem(WATCH_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  };

  const addCode = (key) => {
    if (!codes.includes(key)) persist([...codes, key]);
    setQuery('');
    setHits([]);
  };

  const removeCode = (key) => persist(codes.filter((c) => c !== key));

  const rows = React.useMemo(() => {
    const list = quotes.slice();
    if (sort === 'up') list.sort((a, b) => (Number(b.changePct) || 0) - (Number(a.changePct) || 0));
    if (sort === 'down') list.sort((a, b) => (Number(a.changePct) || 0) - (Number(b.changePct) || 0));
    if (sort === 'name') list.sort((a, b) => String(a.name || a.key).localeCompare(String(b.name || b.key), 'zh-CN'));
    if (sort === 'custom') {
      const order = new Map(codes.map((c, i) => [c, i]));
      list.sort((a, b) => (order.get(a.key) ?? 999) - (order.get(b.key) ?? 999));
    }
    return list;
  }, [quotes, sort, codes]);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>行情自选</Text>
        <Text style={styles.subtitle}>{error ? `行情异常：${error}` : `腾讯优先 · 新浪补漏 · ${codes.length} 只自选`}</Text>
        <View style={styles.chipRow}>
          {SORTS.map((s) => (
            <Chip key={s.key} label={s.label} active={sort === s.key} styles={styles} onPress={() => setSort(s.key)} />
          ))}
          <Chip label={managing ? '完成' : '管理'} active={managing} styles={styles} onPress={() => setManaging((v) => !v)} />
        </View>
        <View style={styles.searchRow}>
          <TextInput
            style={styles.searchInput}
            placeholder="代码 / 名称 / 拼音，如 pfyh"
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={doSearch}
          />
          <TouchableOpacity style={styles.button} onPress={doSearch}><Text style={styles.buttonText}>搜索</Text></TouchableOpacity>
        </View>
      </View>
      <FlatList
        style={styles.list}
        data={rows}
        keyExtractor={(it) => it.key}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
        renderItem={({ item }) => (
          <Card style={styles.card}>
            <View style={styles.row}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 1 }}>
                {marketTag(item.key) ? <Text style={[styles.meta, { marginRight: 4 }]}>[{marketTag(item.key)}]</Text> : null}
                <Text style={styles.name}>{item.name || item.key}</Text>
              </View>
              <ChangeText value={item.changePct} style={styles.num} />
            </View>
            <Text style={styles.meta}>
              {item.key} · 现价 {item.price ?? '—'}
              {Number.isFinite(item.change) ? ` (${item.change > 0 ? '+' : ''}${item.change})` : ''}
              {item.time ? ` · ${item.time}` : ''}
            </Text>
            <Text style={styles.meta}>
              最高 {item.high ?? '—'} · 最低 {item.low ?? '—'}
              {Number.isFinite(item.amount) ? ` · 额 ${(item.amount / 1e8).toFixed(2)}亿${item.amountUnit || ''}` : ''}
              {Number.isFinite(item.turnoverRate) ? ` · 换手 ${item.turnoverRate}%` : ''}
            </Text>
            {managing ? (
              <TouchableOpacity style={{ marginTop: 8, alignSelf: 'flex-start' }} onPress={() => removeCode(item.key)}>
                <Text style={{ color: '#dc2626', fontSize: 13 }}>移除自选</Text>
              </TouchableOpacity>
            ) : null}
          </Card>
        )}
        ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text="暂无行情" />}
      />
      {hits.length > 0 && (
        <View style={{ maxHeight: 240, backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#e8ecf1' }}>
          <FlatList
            data={hits}
            keyExtractor={(it) => it.key}
            renderItem={({ item }) => (
              <TouchableOpacity onPress={() => addCode(item.key)} style={{ padding: 12, borderBottomWidth: 1, borderBottomColor: '#f0f2f5' }}>
                <Text style={styles.name}>{item.name} <Text style={styles.meta}>{item.key}</Text></Text>
              </TouchableOpacity>
            )}
          />
        </View>
      )}
    </View>
  );
}
