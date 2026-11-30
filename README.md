# 馆藏编号拆并后的借调权限和旧引用解释

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构、馆藏规则和 HTTP 接口，执行 `npm start` 在本地启动服务。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。`tools/records.mjs` 仍可单独运行，只提供原始资料接口。

## 来源记录

- `data/labels.json`。标签登记来自不同颁发方，序列按 issuer 与 series 分域。字段为 `id`, `issuer`, `series`, `tag`, `part`, `marks`。
- `data/receipts.json`。实物接收单中可能包含数个按现场标签登记的对象。字段为 `id`, `donation`, `holder`, `labels`, `clause`, `recordedAt`。
- `data/clauses.json`。捐赠约定的公开和借出范围，legalReview 表示有待确定是否适用。字段为 `id`, `public`, `purposes`, `legalReview`。
- `data/loan-slips.json`。库房办理的接交单，物件观察仍按纸单标签记录。字段为 `id`, `receipt`, `at`, `kind`, `reference`, `labels`, `purpose`。`receipt` 引用 `receipts` 的记录标识。
- `data/citations.json`。对外印刷目录的旧版本和所引用的标签。字段为 `id`, `issued`, `labels`, `publicTitle`。
- `data/label-evidence.json`。编目观察，不等于并件已经批准。字段为 `id`, `left`, `right`, `observer`, `kind`, `at`。`left` 引用 `labels` 的记录标识。`right` 引用 `labels` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。

## 编号空间

标签编号只在 `(issuer, series)` 划定的范围内有效。`原厂/J7/007` 与 `捐赠点/2025/007` 是两件不同实物。
服务内部一律使用 `labels` 的记录标识；对外接口可以给 `{ issuer, series, tag }`，例如：

```
GET /labels?issuer=原厂&series=J7&tag=007
```

查不到该范围里的编号返回 422 `unknown-label`，不会退回到其它颁发方的同号标签。
按编号反查保管单元属于库房信息，只对工作人员开放。

## 目录版本与拆并审批

初始目录把每条标签登记为一个“保管单元”。并件和拆件都只是**待审结论**：

1. `POST /proposals`，`{ kind: "merge", left, right }` 或 `{ kind: "split", unit, groups }`。编目员或工作人员提出，`left`/`right`/`unit` 与分组里的编号都可以给 `{ issuer, series, tag }`。
2. `POST /proposals/:id/review`，保存部门（`preservation`）核对实际保管单元，`{ decision: "approve", checked: [...], holder }`。并件要求 `checked` 覆盖两侧全部标签；拆件只要求覆盖 `verified: true` 的组。
3. `POST /proposals/:id/sign`，捐赠协议负责人（`donation-officer`）签认仍有争议的物权范围。捐赠方不同、现保管人不同、两侧条款不同，或缺少标记/接收单支撑时需要签认。
4. `POST /proposals/:id/activate`，生成新的目录版本。

第 1–3 步都不改当前目录，`GET /catalog` 的版本号不变。启用时才写入新版本，目录版本是不可变快照，`GET /catalog/:version` 可回看任意历史版本。
`label-evidence.json` 里 `matching-mark` 是并件的正面依据，`distinct-physical-item` 会直接阻止并件。

拆件时，只有 `verified: true` 且保存部门核对过的分组继承“已核对”状态；未核对的分组会变成 `unverified`，
明确列在 `groups` 之外、或根本没有安排的标签会单独成为待核单元。响应里的 `result.parked` 与 `discrepancies` 会列出这些实物。

## 借调

```
POST /loans                        { receipt | donor, labels, purpose }  -> 登记申请
POST /loans/:reference/deliver     { labels? }                          -> 馆员确认交付
POST /loans/:reference/return      { labels }                           -> 登记归还
GET  /loans/:reference             -> 交付范围、未回库标签、归还流水、冲突
GET  /loans/:reference/outstanding -> 按原交付单列出仍在外的实物与保管责任
```

- 申请阶段按接收单的条款核对用途。`legalReview: true`（如 `terms-b`）表示适用性待定，申请进入 `blocked`，不能交付。
- 交付阶段锁定“当前保管单元”：并件之后，同一实物即使从另一张接收单借出也会被 `label-already-out` 挡住；同一实物同一条款下的重复申请直接沿用原单（`reused: true`）。
- 交付按标签登记。之后即使拆件，已交付的标签仍在 `outstanding` 里，不会被当成已回库；`return` 只接受原交付单上仍在外的标签，否则整单返回 409 `label-not-outstanding`。
- 拆件后某件无法落到具体项时，依赖它的未交付申请进入 `blocked`，`availability.parked` 列出待核实物，`availability.actionable` 列出仍能单独办理的独立部件及其条款核查结果。
- 已有交付单的实物若因并件出现在多张未回库范围内，会在交付日志和 `GET /loans/:reference` 的 `overlap` 中标出，供库房按实际归还核对。

## 旧引用

```
GET /citations/:id
```

按引文 `issued` 日期落到当时有效的目录版本，给出：

- `historical.scope`：引文当时已公开的范围（只含当时公开的标签，不透露其余物件）；
- `entryPoints`：当前仍可无歧义定位、且公开的条目的新编号入口 `catalogId`；
- `status`：`locatable` / `partially-locatable` / `contact-library` / `no-public-portion`；
- `notice`：`partial-scope` 表示只有部分范围能继续查，`contact-library` 表示需要联系馆方。

读者视图不含捐赠方、其他未公开标签或保管人。工作人员用 `X-Viewpoint: staff`（或 `cataloger`、`librarian` 等）查看档案范围；
即便如此，旧引文也不会经由旧编号带出原本就不应披露的捐赠方或其它编号。

## 身份与并发

写接口需要工作人员身份，用 `X-Actor-Role`（或 `Authorization: Bearer <role>:<id>`）声明，例如：

```
X-Actor-Role: cataloger
X-Actor-Role: preservation
X-Actor-Role: donation-officer
X-Actor-Role: librarian
```

读接口按 `X-Viewpoint` 决定读者或工作人员视图，默认读者。借调台账、审批、历史与差异报告只对工作人员开放。

每个响应带 `ETag`。写请求可以带 `If-Match`：读取目录、交付单或借调单之后目录已变化时返回 412 `precondition-failed`，
两边各自成功的回执不会拼出一条当前目录并不支持的借调。服务内写操作串行执行，避免两个请求用同一份旧目录互相覆盖。

## 资料接口

向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。
根路径与 `/records` 保持旧的资料索引行为。`/service` 返回服务说明与可用资料名称。
