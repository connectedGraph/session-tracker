# data

## ip2region_v4.xdb

- 来源：https://github.com/lionsoul2014/ip2region
- 许可证：Apache-2.0（全文在 `../third-party/ip2region-Apache-2.0.txt`）
- 构建时间：2026-07-09（从文件头读取，`openIp2Region().meta.createdAt`）
- 结构：256 字节头部 + 256×256 项向量索引（每项 8 字节）+ 14 字节段索引 + 数据区
- 记录格式：`国家|省或州|城市|运营商|国家码`，缺失字段为 `0`
- 覆盖：中国大陆到城市，境外多数到省/州，部分到城市；结果仅供统计，不保证精确

## 更新

从上游 release 下载新的 `ip2region_v4.xdb` 覆盖本文件即可，读取器按版本号与 IPv4 标识校验，结构不变时无需改代码。测试只断言字段形态与国家码，不绑定具体城市，因此数据更新后测试仍应通过。

## 未包含

IPv6 数据文件未包含。`geo` 查询器对 IPv6 返回 `null`，需要时另行引入 v6 xdb。
