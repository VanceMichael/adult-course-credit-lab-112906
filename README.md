# 联合语言课程的学时划拨与升班承诺

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构和资料接口，执行 `npm start` 在本地启动资料台。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。

## 来源记录

- `data/attendance.json`。academy 为出证校，sessionKey 来自课程共同标识，不随出证机构变更。字段为 `id`, `learner`, `academy`, `sessionKey`, `course`, `category`, `minutes`, `revision`, `taughtBy`。
- `data/exams.json`。机构诊断结论及适用能力，score 为百分数。字段为 `id`, `learner`, `academy`, `skill`, `score`, `course`。
- `data/programs.json`。入班要求及可受理的既有课程版本。字段为 `id`, `fromCourse`, `term`, `writingMin`, `liveMin`, `minOralExam`, `crossUse`。
- `data/classes.json`。真实组合席位按普通和辅导分别登记。字段为 `id`, `program`, `session`, `ordinary`, `oral`。`program` 引用 `programs` 的记录标识。
- `data/learning.json`。目标课堂已经发生的教学事实，以真实到课和教学组件记。字段为 `id`, `learner`, `class`, `training`, `at`, `fact`。`class` 引用 `classes` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。
