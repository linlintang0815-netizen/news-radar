'use strict';

/** 与桌面版一致的浅色主题 + 四套强调色。 */

import AsyncStorage from '@react-native-async-storage/async-storage';

export const ACCENTS = {
  blue: { key: 'blue', label: '蓝', color: '#2563eb', soft: '#eff6ff' },
  green: { key: 'green', label: '绿', color: '#059669', soft: '#ecfdf5' },
  orange: { key: 'orange', label: '橙', color: '#ea580c', soft: '#fff7ed' },
  purple: { key: 'purple', label: '紫', color: '#7c3aed', soft: '#f5f3ff' },
};

const ACCENT_KEY = 'nr:accent';

export function accentOf(key) {
  return ACCENTS[key] || ACCENTS.blue;
}

export async function loadAccent() {
  try {
    const value = await AsyncStorage.getItem(ACCENT_KEY);
    return accentOf(value);
  } catch {
    return ACCENTS.blue;
  }
}

export async function saveAccent(key) {
  try {
    await AsyncStorage.setItem(ACCENT_KEY, key);
  } catch {
    /* 存储失败不影响当前会话 */
  }
  return accentOf(key);
}

export function makeStyles(accent) {
  const up = '#dc2626';
  const down = '#16a34a';
  return {
    container: { flex: 1, backgroundColor: '#f5f7fa' },
    header: {
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 10,
      backgroundColor: '#ffffff',
      borderBottomWidth: 1,
      borderBottomColor: '#e8ecf1',
    },
    title: { fontSize: 20, fontWeight: '700', color: '#111827' },
    subtitle: { fontSize: 12, color: '#6b7280', marginTop: 2 },
    searchRow: { flexDirection: 'row', alignItems: 'center', marginTop: 10 },
    searchInput: {
      flex: 1,
      height: 38,
      borderWidth: 1,
      borderColor: '#d8dee6',
      borderRadius: 8,
      paddingHorizontal: 10,
      backgroundColor: '#ffffff',
      color: '#111827',
      fontSize: 14,
    },
    button: {
      marginLeft: 8,
      height: 38,
      paddingHorizontal: 14,
      borderRadius: 8,
      backgroundColor: accent.color,
      alignItems: 'center',
      justifyContent: 'center',
    },
    buttonText: { color: '#ffffff', fontSize: 14, fontWeight: '600' },
    list: { flex: 1, paddingHorizontal: 12 },
    card: {
      backgroundColor: '#ffffff',
      borderRadius: 10,
      padding: 12,
      marginTop: 10,
      borderWidth: 1,
      borderColor: '#e8ecf1',
    },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    name: { fontSize: 15, fontWeight: '600', color: '#111827', flexShrink: 1 },
    meta: { fontSize: 12, color: '#6b7280', marginTop: 4 },
    num: { fontSize: 15, fontWeight: '600', color: '#111827' },
    up,
    down,
    flat: { color: '#6b7280' },
    empty: { padding: 40, alignItems: 'center', color: '#9ca3af', fontSize: 14 },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8 },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 16,
      marginRight: 8,
      marginTop: 6,
      borderWidth: 1,
      borderColor: '#d8dee6',
      backgroundColor: '#ffffff',
    },
    chipActive: { borderColor: accent.color, backgroundColor: accent.soft },
    chipText: { fontSize: 13, color: '#374151' },
    chipTextActive: { color: accent.color, fontWeight: '600' },
    tabBar: {
      flexDirection: 'row',
      backgroundColor: '#ffffff',
      borderTopWidth: 1,
      borderTopColor: '#e8ecf1',
      paddingBottom: 6,
    },
    tab: { flex: 1, alignItems: 'center', paddingVertical: 8 },
    tabText: { fontSize: 11, color: '#6b7280', marginTop: 2 },
    tabTextActive: { color: accent.color, fontWeight: '600' },
    tabIcon: { fontSize: 18, color: '#9ca3af' },
    tabIconActive: { fontSize: 18, color: accent.color },
    section: { fontSize: 13, fontWeight: '600', color: '#374151', marginTop: 14, marginBottom: 2 },
    badge: { fontSize: 11, color: accent.color },
  };
}
