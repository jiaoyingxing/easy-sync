import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 机器防线：执行器里「构造后仍会被改写」的字段（晚绑定字段）不得在构造时
 * 直接传给 `new X(…)` 或普通函数调用。被传进去的对象会活过构造函数，
 * 之后字段整实例替换时它会继续握着旧对象——文本等价校验抓不到这类问题。
 *
 * 判定口径：
 * - 晚绑定字段＝在非构造函数成员或访问器里被 `=`、复合赋值、`++/--` 赋值的
 *   已声明实例字段（含构造函数参数属性）；
 * - 构造函数体与字段初始化器里的调用实参必须逐层检查（对象字面量属性值、
 *   数组元素都算直接实参）；
 * - 箭头函数、函数表达式、类表达式、对象/类方法体属于惰性求值，跳过。
 */

interface Violation {
  readonly field: string;
  readonly line: number;
}

interface Detection {
  readonly lateFields: ReadonlySet<string>;
  readonly violations: readonly Violation[];
}

function isThisFieldAccess(node: ts.Node): node is ts.PropertyAccessExpression {
  return ts.isPropertyAccessExpression(node)
    && node.expression.kind === ts.SyntaxKind.ThisKeyword
    && ts.isIdentifier(node.name);
}

function assignedThisField(node: ts.Node): string | null {
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    const isAssignment = operator === ts.SyntaxKind.EqualsToken
      || (operator >= ts.SyntaxKind.FirstCompoundAssignment
        && operator <= ts.SyntaxKind.LastCompoundAssignment);
    if (isAssignment && isThisFieldAccess(node.left)) return node.left.name.text;
  }
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && (node.operator === ts.SyntaxKind.PlusPlusToken
      || node.operator === ts.SyntaxKind.MinusMinusToken)
    && isThisFieldAccess(node.operand)
  ) {
    return node.operand.name.text;
  }
  return null;
}

function isLazyBoundary(node: ts.Node): boolean {
  return ts.isArrowFunction(node)
    || ts.isFunctionExpression(node)
    || ts.isClassExpression(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node);
}

/** 收集实参表达式里“调用时立即求值”的晚绑定字段引用。 */
function collectEagerFields(
  node: ts.Node,
  lateFields: ReadonlySet<string>,
  out: string[],
): void {
  if (isLazyBoundary(node)) return;
  if (isThisFieldAccess(node) && lateFields.has(node.name.text)) {
    out.push(node.name.text);
  }
  ts.forEachChild(node, (child) => collectEagerFields(child, lateFields, out));
}

/** 收集函数体内的调用点；函数边界内的调用不属构造时求值。 */
function collectCallViolations(
  node: ts.Node,
  lateFields: ReadonlySet<string>,
  sourceFile: ts.SourceFile,
  out: Violation[],
): void {
  if (isLazyBoundary(node)) return;
  if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
    for (const argument of node.arguments ?? []) {
      const fields: string[] = [];
      collectEagerFields(argument, lateFields, fields);
      for (const field of fields) {
        out.push({
          field,
          line: sourceFile.getLineAndCharacterOfPosition(argument.getStart(sourceFile)).line + 1,
        });
      }
    }
  }
  ts.forEachChild(node, (child) => collectCallViolations(child, lateFields, sourceFile, out));
}

function detectLateBoundInjection(text: string, className: string): Detection {
  const sourceFile = ts.createSourceFile(
    "sample.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const cls = sourceFile.statements.find(
    (statement): statement is ts.ClassDeclaration =>
      ts.isClassDeclaration(statement) && statement.name?.text === className,
  );
  if (!cls) throw new Error(`class ${className} not found`);

  const declaredFields = new Set<string>();
  let ctor: ts.ConstructorDeclaration | undefined;
  for (const member of cls.members) {
    if (ts.isConstructorDeclaration(member)) {
      ctor = member;
      for (const parameter of member.parameters) {
        if (ts.isIdentifier(parameter.name) && parameter.modifiers?.length) {
          declaredFields.add(parameter.name.text);
        }
      }
    } else if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      declaredFields.add(member.name.text);
    }
  }
  if (!ctor) throw new Error(`class ${className} has no constructor`);

  const lateFields = new Set<string>();
  const collectLate = (node: ts.Node): void => {
    const name = assignedThisField(node);
    if (name) lateFields.add(name);
    ts.forEachChild(node, collectLate);
  };
  for (const member of cls.members) {
    if (ts.isConstructorDeclaration(member) || ts.isPropertyDeclaration(member)) continue;
    ts.forEachChild(member, collectLate);
  }
  for (const name of [...lateFields]) {
    if (!declaredFields.has(name)) lateFields.delete(name);
  }

  const violations: Violation[] = [];
  ts.forEachChild(ctor.body ?? ctor, (child) =>
    collectCallViolations(child, lateFields, sourceFile, violations));
  for (const member of cls.members) {
    if (!ts.isPropertyDeclaration(member) || !member.initializer) continue;
    collectCallViolations(member.initializer, lateFields, sourceFile, violations);
  }

  return { lateFields, violations };
}

describe("executor late-bound field injection gate", () => {
  it("flags a constructor that passes a late-bound field directly to new", () => {
    const sample = `
class Store {
  constructor(readonly source: unknown) {}
}
class Sample {
  private late = 0;
  private kept = 0;
  private readonly store: Store;
  constructor() {
    this.store = new Store(this.late);
    register(() => this.kept);
  }
  run(): void {
    this.late = 1;
    this.kept = 2;
  }
}
declare function register(callback: () => void): void;
`;
    const detection = detectLateBoundInjection(sample, "Sample");
    expect([...detection.lateFields].sort()).toEqual(["kept", "late"]);
    expect(detection.violations.map((violation) => violation.field)).toEqual(["late"]);
  });

  it("keeps the live SyncExecutor free of constructor-time late-bound capture", () => {
    const source = readFileSync("src/sync/sync-executor.ts", "utf8");
    const detection = detectLateBoundInjection(source, "SyncExecutor");

    // 反假绿：晚绑定集合必须非空，且确实包含本次发现的 provider。
    // （scanner／vaultName／diag 构造后不改写，允许直接注入。）
    expect(detection.lateFields.size).toBeGreaterThan(0);
    expect(detection.lateFields.has("provider")).toBe(true);
    expect(detection.lateFields.has("scanner")).toBe(false);

    expect(
      detection.violations,
      detection.violations
        .map((violation) => `${violation.field} @L${violation.line}`)
        .join(", "),
    ).toEqual([]);
  });
});
