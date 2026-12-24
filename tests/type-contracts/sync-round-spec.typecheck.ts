/**
 * 轮次规格判别联合的纯类型负例。
 *
 * 由 tsconfig.type-contracts.json 单独编译，不导入 vitest 或测试夹具；
 * 避免为了三条编译期断言把整份运行期测试的依赖拖进类型检查。
 * `@ts-expect-error` 在对应错误消失时会变成未使用指令，从而让类型检查失败。
 */
import type { SyncRoundSpec } from "../../src/sync/sync-round-spec";

// @ts-expect-error automatic sync cannot originate a recovery round
export const automaticRecovery: SyncRoundSpec = { kind: "recover-remote-scope", origin: "auto" };
// @ts-expect-error observation rounds cannot carry community plugin join authorizations
export const observationJoin: SyncRoundSpec = { kind: "observe-ledger", origin: "manual", communityPluginJoins: [] };
// @ts-expect-error preview rounds cannot carry recovery flags
export const previewRecovery: SyncRoundSpec = { kind: "preview", origin: "manual", recoverV2RemoteScope: true };
