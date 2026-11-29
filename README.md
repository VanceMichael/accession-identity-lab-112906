# 馆藏编号拆并后的借调权限和旧引用解释

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构和资料接口，执行 `npm start` 在本地启动资料台。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。

## 来源记录

- `data/labels.json`。标签登记来自不同颁发方，序列按 issuer 与 series 分域。字段为 `id`, `issuer`, `series`, `tag`, `part`, `marks`。
- `data/receipts.json`。实物接收单中可能包含数个按现场标签登记的对象。字段为 `id`, `donation`, `holder`, `labels`, `clause`, `recordedAt`。
- `data/clauses.json`。捐赠约定的公开和借出范围，legalReview 表示有待确定是否适用。字段为 `id`, `public`, `purposes`, `legalReview`。
- `data/loan-slips.json`。库房办理的接交单，物件观察仍按纸单标签记录。字段为 `id`, `receipt`, `at`, `kind`, `reference`, `labels`, `purpose`。`receipt` 引用 `receipts` 的记录标识。
- `data/citations.json`。对外印刷目录的旧版本和所引用的标签。字段为 `id`, `issued`, `labels`, `publicTitle`。
- `data/label-evidence.json`。编目观察，不等于并件已经批准。字段为 `id`, `left`, `right`, `observer`, `kind`, `at`。`left` 引用 `labels` 的记录标识。`right` 引用 `labels` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。
