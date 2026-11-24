'use strict';

import React from 'react';
import { View, Text, TouchableOpacity } from 'react-native';

export function Card({ children, style }) {
  return <View style={[{ backgroundColor: '#fff', borderRadius: 10, padding: 12, marginTop: 10, borderWidth: 1, borderColor: '#e8ecf1' }, style]}>{children}</View>;
}

export function ChangeText({ value, suffix = '%', style }) {
  const n = Number(value);
  const color = !Number.isFinite(n) ? '#6b7280' : n > 0 ? '#dc2626' : n < 0 ? '#16a34a' : '#6b7280';
  const sign = Number.isFinite(n) && n > 0 ? '+' : '';
  return <Text style={[{ color, fontWeight: '600' }, style]}>{Number.isFinite(n) ? `${sign}${n.toFixed(2)}${suffix}` : '—'}</Text>;
}

export function Empty({ text = '暂无数据' }) {
  return <View style={{ padding: 40, alignItems: 'center' }}><Text style={{ color: '#9ca3af', fontSize: 14 }}>{text}</Text></View>;
}

export function Chip({ label, active, onPress, styles }) {
  return (
    <TouchableOpacity onPress={onPress} style={[styles.chip, active && styles.chipActive]}>
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </TouchableOpacity>
  );
}
