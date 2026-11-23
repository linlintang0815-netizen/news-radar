# 代码表来源与协议

本目录下的行情代码表**来自 StockWidget**（作者 `sbr0574`），在其原始仓库中位于
`resources/data/`：

- 仓库：https://github.com/sbr0574/StockWidget
- 协议：**Apache-2.0**（见 https://github.com/sbr0574/StockWidget/blob/main/LICENSE）

> 来自 StockWidget，Apache-2.0，https://github.com/sbr0574/StockWidget

## 文件清单

| 文件 | 内容 | 条目数 | last_update |
| --- | --- | --- | --- |
| `stock_sh.json` | 上海主板 / 科创板 | 2360 | 2026-11-12 |
| `stock_sz.json` | 深圳主板 / 创业板 | 2942 | 2026-11-12 |
| `stock_bj.json` | 北交所 | 355 | 2026-11-12 |
| `stock_hk.json` | 港股（含港股基金） | 3274 | 2026-11-12 |
| `stock_us.json` | 美股 | 13245 | 2026-11-12 |
| `fund_cn.json` | 场内基金 | 2221 | 2026-11-12 |
| `index_cn.json` | 境内指数 | 544 | 2026-10-27 |
| `index_global.json` | 全球指数 | 51 | 2026-10-27 |
| `futures_sh.json` | 国内期货 | 255 | 2026-11-12 |

`cache_us_cn_aliases.json` 与 `codes_update_status.json` 是 StockWidget 的缓存/状态文件，
不是代码表，桌面端**不加载**。

## 格式

每份文件：

```json
{
  "last_update": "YYYY-MM-DD",
  "codes": {
    "<key>": { "code": "600000", "market": "sh", "type": "沪", "name": "浦发银行",
               "name_en": "Shanghai Pudong Development Bank", "py": "pfyh", "abbr": "pfyh" }
  }
}
```

- `key` 是全局唯一键，形如 `sh600000` / `hk00700` / `usaapl` / `gbdji` / `nf` 类期货为 `ad2612`。
- `market`：`sh` / `sz` / `bj` / `hk` / `us` / `gb`。
- `type`：`沪` / `深` / `京` / `科` / `创` / `港` / `基` / `美` / `指` / `期`。
- `py` 为全拼、`abbr` 为拼音首字母，用于零依赖的拼音首字母搜索。

## 使用与再分发

Apache-2.0 允许修改与再分发，前提是保留原始版权与协议声明。本目录保留原始 JSON 内容，
未做字段删改；桌面端仅在运行时读取，不改写这些文件。
