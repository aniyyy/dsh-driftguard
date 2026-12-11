# Changelog

## 0.4.0

- 新增 cross-turn-sticky 判据：从真用户消息（排除系统注入）机械提取接口端点令牌，
  prev/current 跨 turn 保留；当本 turn 持续触碰上一个问题的端点、与当前问题端点
  无交集时升级 L2（2 次）/ L3（4 次），复用现有 L3 收口硬闸。显式引用词
  （对齐/之前/对比 等）抑制误报。
- 新增 3 个配置项 enableCrossTurnSticky / crossTurnStickySoft / crossTurnStickyHard；
  投影 stateVersion 5 → 6。
- 目标会话回放验证：turn2 step27 @3.43min 触发 L3，其余 turn 无误报；
  单测 34 → 38 项全绿。

## 0.3.0

- 时间口径改为"生成时间 genMs"（每步累加），不再用墙钟或活跃间隔等待；
  实测旧口径在某些 turn 会算出负值，墙钟含大量用户等待导致阈值失真。
- 新增 reversal-loop 判据：检测用户纠正前提后连续自我推翻（可见文本里的
  "推翻/不成立/更正/纠正/说错"等词），沉默步不清零；全库 131 turn 校准后
  仅目标 turn 命中，L2 阈值 2 步、L3 阈值 3 步。
- 新增仓库逃逸（rootEscapeLimit=3）判据；删除不可靠的仓库切换数判据。
- 修复凭据守卫误杀：`mkdir -p` / `cp -p` / `docker -p` / `tar -cpvf` 不再被拦，
  仅对真实客户端或紧贴值形式的 `-p` 判为密码。
- 文件触碰改为累计口径 + 行区间重叠判据；grep flag 不再被当文件名。
- L3 收口闸门（第 8 步后生效）：异常升级到 L3 时只放行提问/写结论类工具。
- 单测 31 → 34 项全绿；README / DETAIL / 实施报告同步。

## 0.2.0

- v2 漂移限额：active-time / reasoning / silent-steps / file-touch / ambiguity 等判据。
