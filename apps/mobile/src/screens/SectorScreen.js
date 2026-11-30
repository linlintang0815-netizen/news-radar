'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import { getSector, getThemeRanker } from '../engine';
import { Card, ChangeText, Chip, Empty } from '../components';

const KINDS = [
  { key: 'concept', label: '概念' },
  { key: 'industry', label: '行业' },
  { key: 'style', label: '风格' },
  { key: 'area', label: '地区' },
];
const VIEWS = [
  { key: 'sector', label: '板块行情' },
  { key: 'theme', label: '题材排行' },
];
const THEME_SORTS = [
  { key: 'board', label: '涨幅' },
  { key: 'count', label: '数量' },
];

export default function SectorScreen({ styles }) {
  const [view, setView] = useState('sector');
  const [kind, setKind] = useState('concept');
  const [sort, setSort] = useState('board');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(null);
  const [themeNote, setThemeNote] = useState('');

  const loadSector = useCallback(async (force = false) => {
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

  const loadTheme = useCallback(async (force = false) => {
    setLoading(true);
    try {
      // 题材池依赖板块缓存；先让板块引擎补齐 members/boards。
      await getSector().poll({ force });
      const res = await getThemeRanker().getThemeRanking({ sort, limit: 0, force });
      setRows(Array.isArray(res.rows) ? res.rows : []);
      setAt(res.at ? new Date(res.at).toLocaleString('zh-CN') : null);
      setLoaded(true);
      setThemeNote(
        !res.ok
          ? `${res.code || 'ERROR'}：${res.error || '题材池不可用，请先刷新板块'}`
          : `${res.stats?.pool ?? '—'} 只 / ${res.stats?.matched ?? '—'} 题材匹配${res.marketStale ? ' · 行情非当日' : ''}`,
      );
    } finally {
      setLoading(false);
    }
  }, [sort]);

  React.useEffect(() => {
    if (view === 'sector') loadSector(false);
    else loadTheme(false);
  }, [view, loadSector, loadTheme]);

  const reload = (force) => (view === 'sector' ? loadSector(force) : loadTheme(force));

  const filtered = query.trim()
    ? rows.filter((r) => (r.name || '').includes(query.trim()) || (r.leadingName || '').includes(query.trim()))
    : rows;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>板块 · 题材</Text>
        <Text style={styles.subtitle}>{at ? `更新于 ${at}` : '端侧直连腾讯板块字典'}</Text>
        <View style={styles.chipRow}>
          {VIEWS.map((v) => (
            <Chip key={v.key} label={v.label} active={view === v.key} styles={styles} onPress={() => setView(v.key)} />
          ))}
        </View>
        <View style={styles.chipRow}>
          {view === 'sector'
            ? KINDS.map((k) => (
                <Chip key={k.key} label={k.label} active={kind === k.key} styles={styles} onPress={() => setKind(k.key)} />
              ))
            : THEME_SORTS.map((s) => (
                <Chip key={s.key} label={s.label} active={sort === s.key} styles={styles} onPress={() => setSort(s.key)} />
              ))}
        </View>
        <View style={styles.searchRow}>
          <TextInput style={styles.searchInput} placeholder={view === 'sector' ? '筛选板块 / 领涨股' : '筛选题材 / 领涨股'} value={query} onChangeText={setQuery} />
          <TouchableOpacity style={styles.button} onPress={() => reload(true)}><Text style={styles.buttonText}>刷新</Text></TouchableOpacity>
        </View>
        {view === 'theme' && themeNote ? <Text style={[styles.meta, { marginTop: 6 }]}>{themeNote}</Text> : null}
      </View>
      <FlatList
        style={styles.list}
        data={filtered}
        keyExtractor={(it, i) => String(it.sectorId || it.id || i)}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => reload(true)} tintColor="#2563eb" />}
        renderItem={({ item, index }) => view === 'sector' ? (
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
        ) : (
          <Card style={styles.card}>
            <View style={styles.row}>
              <Text style={styles.name}>{index + 1}. {item.name} · {item.count ?? item.stockCount ?? '—'}只</Text>
              <ChangeText value={item.boardPct ?? item.avgPct} style={styles.num} />
            </View>
            <Text style={styles.meta}>
              {item.boardName ? `锚定 ${item.boardName}${item.boardMatch ? `(${item.boardMatch})` : ''} · ` : ''}
              均价 {Number.isFinite(item.avgPct) ? `${item.avgPct > 0 ? '+' : ''}${item.avgPct.toFixed(2)}%` : '—'}
              {item.top && item.top[0] ? ` · 领涨 ${item.top[0].name || item.top[0].code || '—'}` : ''}
            </Text>
          </Card>
        )}
        ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text={loaded ? '没有匹配的数据' : '正在加载…'} />}
      />
    </View>
  );
}
