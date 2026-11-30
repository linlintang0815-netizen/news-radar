'use strict';

import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, Alert } from 'react-native';
import { installStorage } from './storage';
import { loadAccent, saveAccent, makeStyles, ACCENTS } from './theme';
import FeedScreen from './screens/FeedScreen';
import SectorScreen from './screens/SectorScreen';
import HotpoolScreen from './screens/HotpoolScreen';
import QuotesScreen from './screens/QuotesScreen';
import AIScreen from './screens/AIScreen';
import SettingsScreen from './screens/SettingsScreen';

const TABS = [
  { key: 'feed', label: '快讯', icon: '◉', Screen: FeedScreen },
  { key: 'sector', label: '板块', icon: '▦', Screen: SectorScreen },
  { key: 'hotpool', label: '热点', icon: '♨', Screen: HotpoolScreen },
  { key: 'quotes', label: '行情', icon: '◧', Screen: QuotesScreen },
  { key: 'ai', label: 'AI', icon: '✦', Screen: AIScreen },
  { key: 'settings', label: '设置', icon: '⚙', Screen: SettingsScreen },
];

export default function App() {
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState('feed');
  const [accent, setAccent] = useState(ACCENTS.blue);

  useEffect(() => {
    (async () => {
      await installStorage({ onError: (e) => Alert.alert('存储异常', e && e.message ? e.message : String(e)) });
      const a = await loadAccent();
      setAccent(a);
      setReady(true);
    })();
  }, []);

  const changeAccent = async (key) => {
    const next = await saveAccent(key);
    setAccent(next);
  };

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f5f7fa' }}>
        <ActivityIndicator color="#2563eb" />
        <Text style={{ marginTop: 12, color: '#6b7280' }}>正在准备本地数据…</Text>
      </View>
    );
  }

  const styles = makeStyles(accent);
  const Active = TABS.find((t) => t.key === tab).Screen;

  return (
    <View style={styles.container}>
      <Active styles={styles} accentKey={accent.key} onAccent={changeAccent} />
      <View style={styles.tabBar}>
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <TouchableOpacity key={t.key} style={styles.tab} onPress={() => setTab(t.key)}>
              <Text style={active ? styles.tabIconActive : styles.tabIcon}>{t.icon}</Text>
              <Text style={active ? styles.tabTextActive : styles.tabText}>{t.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}
