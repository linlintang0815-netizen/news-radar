'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetchQuotes, searchCodes } from '../engine';
import { Card, ChangeText, Empty } from '../components';

const DEFAULT_CODES = ['sh600000', 'sz000001', 'sz300750', 'hk00700'];
const WATCH_KEY = 'nr:watchlist';

export default function QuotesScreen({ styles }) {
  const [codes, setCodes] = useState(DEFAULT_CODES);
  const [quotes, setQuotes] = useState([]);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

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

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>行情自选</Text>
        <Text style={styles.subtitle}>{error ? error : '腾讯优先 · 新浪补漏 · 长按移除'}</Text>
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
        data={quotes}
        keyExtractor={(it) => it.key}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
        renderItem={({ item }) => (
          <TouchableOpacity onLongPress={() => removeCode(item.key)} activeOpacity={0.7}>
            <Card style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.name}>{item.name || item.key}</Text>
                <ChangeText value={item.changePct} style={styles.num} />
              </View>
              <Text style={styles.meta}>
                {item.key} · 现价 {item.price ?? '—'} · {item.time || ''}
              </Text>
            </Card>
          </TouchableOpacity>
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
