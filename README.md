# 联合语言课程的学时划拨与升班承诺

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留；在此基础上提供一套可运行的
Node.js 转学教务服务：接收各机构报读与证明、按双方认可的课程版本折抵训练、核验席位后给出
升班承诺，并在开课前资料被更正时重新判断还欠什么。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构、资料接口和转学业务规则，
执行 `npm start` 在本地启动。默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。

- `GET /` 或 `GET /records`：可用资料名称；`GET /records/<名称>`：按原样返回该类原始记录。
- 根路径与 `/records` 的只读行为保持不变，原有测试继续覆盖。
- 业务接口在 `/api/...` 下，使用 `Authorization: Bearer <token>` 识别身份。

## 来源记录

- `data/attendance.json`。academy 为出证校，sessionKey 来自课程共同标识，不随出证机构变更。字段为 `id`, `learner`, `academy`, `sessionKey`, `course`, `category`, `minutes`, `revision`, `taughtBy`。
- `data/exams.json`。机构诊断结论及适用能力，score 为百分数。字段为 `id`, `learner`, `academy`, `skill`, `score`, `course`。
- `data/programs.json`。入班要求及可受理的既有课程版本。字段为 `id`, `fromCourse`, `term`, `writingMin`, `liveMin`, `minOralExam`, `crossUse`。
- `data/classes.json`。真实组合席位按普通和辅导分别登记。字段为 `id`, `program`, `session`, `ordinary`, `oral`。`program` 引用 `programs` 的记录标识。
- `data/learning.json`。目标课堂已经发生的教学事实，以真实到课和教学组件记。字段为 `id`, `learner`, `class`, `training`, `at`, `fact`。`class` 引用 `classes` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。

## 业务规则

### 只认一次授课事实

`sessionKey` 表示同一段授课，不随出证机构变化。教务在评估时：

- 按 `sessionKey` 合并课时，转出校与授课校分别出证不会重复计入；
- 各出证机构以自己最新的 `revision` 为当前证明；不同机构的修订号互不覆盖；
- `academy === taughtBy` 的机构是授课事实的权威来源，转出证明只是它的副本；
- 转出证明与授课事实不一致时，在 `materialsToUpdate` 中列出需由转出方更新材料的凭据，
  学员通知中会看到具体缺哪份材料；
- 授课校自己的当前证明互相矛盾（例如同时声明不同训练类别）时，该段课时暂不计入，
  并给出 `evidence_conflict`，须由原授课机构更正后再划拨。

### 折抵与上限

- 教务用 `recognize` 确认课程版本（`course`）、适用学期（`term`）和可折抵训练单元（`units`）。
  版本必须等于入班标准的 `fromCourse`，学期必须等于 `term`；否则拒绝。
- `writing` 只能由书面训练课时折抵，`live`（现场口语）只能由口语课时折抵；不能用书面训练包
  顶替现场口语。
- 同一训练单元的划拨上限是该份入班合同（`programs.writingMin` / `liveMin`）的剩余额度，
  而不是源记录的总课时。
- 一份记录可只划拨一部分，余额留在该授课记录上；它能否用于另一门课，按最初占用它的
  合同 `crossUse` 核对。`crossUse: false` 的申请占用过该记录后，后续申请不能再使用它。
- 折抵只使用本申请 `evidenceIds` 许可覆盖的凭据。范围外的记录无法查询，也无法划拨。

### 升班承诺与席位

- 只有先修结果全部满足（书面、口语课时达到合同要求，且口语考试成绩不低于 `minOralExam`）
  才能建立承诺；否则返回 `prerequisites_not_met` 并列出还欠什么。
- 承诺按学员持有席位：一个普通课位 + 一个口语辅导位，不能只占普通位要求学员放弃口语辅导。
- 席位按学员合并计算，承诺、已登记教学事实和补学保留位不会给同一学员重复计数，也不会
  挤掉其他已获位置的学员。容量不足时返回 `seats_unavailable`，并附完整占用情况。
- 承诺带 `validUntil`（按目标学期推算），过期状态显示为 `lapsed`。

### 更正、复核与补学

- 原授课机构可在开课前补送、更正或撤回自己的证明。更正用更高的 `revision`。
- 已有承诺时，任何凭据变化都会把未上课的承诺转为 `review_required`；已上课（`fulfilled`）
  的承诺不会被抹掉，只会按新事实标记为 `supplement_required` 并保留已完成部分。
- `review` 会重新判断欠项：若复核表明须补口语，可用 `plan` 生成补学计划，包含
  `supplement_training`、`defer_training`（暂缓后续训练范围）和 `retain_completed`
  （保留已完成的新班训练）。
- 补学计划登记席位时也受真实剩余容量约束，不能另许超过名额的组合。
- 已兑现并开始上课的承诺不能取消（`promise_fulfilled`）。

### 可见范围

| 身份 | 可以查看 |
| --- | --- |
| 教务 `academic` | 全部申请、评估、席位和补学计划 |
| 学员 `learner` | 自己的申请、每段课时抵了哪个训练、承诺有效期、更正后还能学什么 |
| 原机构 `academy` | 只看到自己出具的凭据及需要更新的材料，以及课时记录与授课事实的差异 |
| 教师 `teacher` | 自己所教班级的有效到课、待办训练和席位概况 |

教师不能读取与班级无关的原校记录；原机构不能查看目标班其他学员信息。

## HTTP 接口

除根路径与 `/records` 外，所有接口需要 Bearer 身份，演示令牌见 `src/auth.mjs`；
生产可用 `RECORDS_IDENTITIES` 环境变量注入，格式为 `{"token": {"role": "...", "id": "..."}}`。
用 `STATE_FILE=...` 指定持久化文件；不指定则仅驻留内存。写接口支持 `Idempotency-Key` 头。

| 方法与路径 | 作用 |
| --- | --- |
| `POST /api/applications` | 建立申请并提交 `attendance` / `exams`（资料台 `id` 或机构合成格式对象） |
| `GET /api/applications` | 按身份列出可见申请 |
| `GET /api/applications/:id` | 申请详情（按身份裁剪） |
| `POST /api/applications/:id/evidence` | 补送凭据 |
| `POST /api/applications/:id/evidence/:eid` | `{"action":"withdraw"}` 撤回；或提交 `record` 更正 |
| `POST /api/applications/:id/recognize` | 教务确认 `course`、`term`、`units` |
| `GET /api/applications/:id/evaluate` | 折抵、欠项、材料更新、冲突与承诺状态 |
| `POST /api/applications/:id/allocations` | 按授课记录划拨 `minutes` |
| `POST /api/applications/:id/allocations/:aid` | 撤回一次划拨 |
| `POST /api/applications/:id/promise` | 建立升班承诺（须先修满足且组合可兑现） |
| `GET /api/applications/:id/promise` | 查询承诺与当前评估 |
| `POST /api/applications/:id/review` | 复核：重新判断欠项，更新承诺状态 |
| `POST /api/applications/:id/plan` | 生成补学计划，可附带 `seatReservations` |
| `GET /api/applications/:id/plan` | 查询当前补学计划 |
| `POST /api/applications/:id/notices` | 学员/机构可见的通知与待更新材料 |
| `POST /api/applications/:id/cancel` | 取消未开始的承诺 |
| `POST /api/applications/:id/close` | 结束申请 |
| `GET /api/classes` | 教务/教师可见班级与席位 |
| `GET /api/classes/:id/roster` | 班级有效到课、待办训练（可用 `?learner=`） |
| `GET /api/classes/:id/seats` | 教务查看完整席位占用 |
| `POST /api/classes/:id/learning` | 登记教学事实（教师/教务） |
| `POST /api/learning/:id` | 更正教学事实 |
| `POST /api/plans/:id/status` | 更新补学计划状态 |

## 演示流程

```bash
npm start
TOKEN='Authorization: Bearer academic-token'
curl -s -H "$TOKEN" -H 'Content-Type: application/json' \
  -d '{"learner":"person-a","classId":"class-2","attendance":["credit-a","credit-b","credit-c","credit-d"],"exams":["exam-a","exam-b"]}' \
  http://127.0.0.1:8090/api/applications
```

示例数据中 `shared-37` 的授课校 Q 已把该段更正为修订 2（80 分钟），而转出校 V 的证明仍是
180 分钟。评估会按 80 分钟计入，并把 V 的证明列为待更新材料——这正是“实际完成量只能认
一次”和“转出证明与授课记录不符时告知学员更新材料”的场景。
