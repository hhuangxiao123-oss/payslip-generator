// 工资条生成器 · 核心逻辑测试
// 读 index.html 里同一份 <script>，在 vm 里跑（无 DOM，UI 初始化自动跳过），
// 断言解析/映射/验算/ZIP/工资条 HTML。任一失败即非零退出。
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error("FAIL: index.html 里没找到 <script>"); process.exit(1); }

const sandbox = { window: {}, TextEncoder, TextDecoder, console };
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox);
const P = sandbox.window.Payslip;
if (!P) { console.error("FAIL: window.Payslip 未导出"); process.exit(1); }

let pass = 0, fail = 0;
function t(name, cond, extra) {
  if (cond) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name + (extra ? " :: " + extra : "")); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// --- 1. TSV 解析（Excel 粘贴） ---
const demo = fs.readFileSync(path.join(root, "index.html"), "utf8")
  .match(/const DEMO_TSV = \[([\s\S]*?)\]\.join\("\\n"\)/);
const demoTsv = eval("[" + demo[1] + "]").join("\n");
const tsvRows = P.parseDelimited(demoTsv);
t("TSV 解析 6 行 12 列", tsvRows.length === 6 && tsvRows[0].length === 12, JSON.stringify([tsvRows.length, tsvRows[0] && tsvRows[0].length]));
t("TSV 表头首格是姓名", tsvRows[0][0] === "姓名", tsvRows[0][0]);

// --- 2. CSV 解析（含引号、¥、千分位） ---
const csvText = fs.readFileSync(path.join(root, "test-data", "test-5.csv"), "utf8");
const csvRows = P.parseDelimited(csvText);
t("CSV 解析 6 行 12 列", csvRows.length === 6 && csvRows[0].length === 12);
t("CSV 引号字段保留 ¥5,500.00", csvRows[2][2] === "¥5,500.00", csvRows[2][2]);
t("CSV 引号内逗号不切分", eq(P.parseDelimited('a,"b,c",d')[0], ["a", "b,c", "d"]));

// --- 3. 金额解析与格式化 ---
t("parseMoney ¥8,500.00 = 850000 分", P.parseMoney("¥8,500.00").cents === 850000);
t("parseMoney 1,234.5 = 123450 分", P.parseMoney(" 1,234.5 ").cents === 123450);
t("parseMoney 空串算 0 不报错", P.parseMoney("").valid && P.parseMoney("").cents === 0);
t("parseMoney abc 判无效", P.parseMoney("abc").valid === false);
t("fmt 712000 = 7,120.00", P.fmt(712000) === "7,120.00", P.fmt(712000));
t("fmt -5000 = -50.00", P.fmt(-5000) === "-50.00", P.fmt(-5000));

// --- 4. 列角色自动识别 ---
const headers = csvRows[0];
const expectedRoles = ["name","code","income","income","income","income","deduct","deduct","deduct","incomeTotal","deductTotal","net"];
const gotRoles = headers.map((h) => P.guessRole(h, []));
t("12 列角色全认对", eq(gotRoles, expectedRoles), JSON.stringify(gotRoles));
t("未知数字列默认忽略不瞎猜", P.guessRole("自定义列1", ["123"]) === "ignore");
t("未知文本列默认忽略", P.guessRole("入职日期", ["2024-01-01"]) === "ignore");

// --- 4b. 记住的映射优先于自动识别 ---
t("记住的映射优先于自动猜测", P.resolveRole("绩效奖金", [], {"绩效奖金":"deduct"}) === "deduct");
t("没有记住的映射时走自动识别", P.resolveRole("绩效奖金", [], {}) === "income");
t("记住的非法角色值被忽略", P.resolveRole("绩效奖金", [], {"绩效奖金":"bogus"}) === "income");
t("记住的映射不影响别的列", P.resolveRole("基本工资", [], {"绩效奖金":"deduct"}) === "income");

// --- 5. 逐人验算：5 人 CSV，4 通过 1 报错（陈静） ---
const columns = headers.map((h, j) => ({
  header: h, role: P.guessRole(h, csvRows.slice(1, 4).map((r) => r[j])),
}));
const res = P.verifyRows(columns, csvRows.slice(1));
t("验算共 5 人", res.persons.length === 5);
t("验算 4 通过 1 有误", res.okCount === 4 && res.errCount === 1, res.okCount + "/" + res.errCount);
const chen = res.persons.find((p) => p.name === "陈静");
t("陈静被标红拦住", chen && !chen.ok, chen && JSON.stringify(chen.errors));
t("陈静报错含“实发不符”", chen && chen.errors.some((e) => e.includes("实发不符")), chen && chen.errors.join(";"));
t("陈静报错含正确值 7,120.00", chen && chen.errors.some((e) => e.includes("7,120.00")), chen && chen.errors.join(";"));
t("陈静报错含差 -50.00", chen && chen.errors.some((e) => e.includes("-50.00")), chen && chen.errors.join(";"));
t("其余 4 人全部通过", res.persons.filter((p) => p.name !== "陈静").every((p) => p.ok));

// --- 6. 应发合计对不上也要拦 ---
const cols2 = columns.map((c) => ({ ...c }));
const rows2 = csvRows.slice(1).map((r) => r.slice());
rows2[0][9] = "9999"; // 张伟应发合计改错
const res2 = P.verifyRows(cols2, rows2);
t("应发合计错被拦住", res2.persons[0].errors.some((e) => e.includes("应发合计不符")), res2.persons[0].errors.join(";"));

// --- 7. 同名同工号疑似重复要拦 ---
const rows3 = csvRows.slice(1).map((r) => r.slice());
rows3.push(rows3[0].slice());
const res3 = P.verifyRows(columns, rows3);
t("重复行被拦住", res3.persons[5].errors.some((e) => e.includes("疑似重复")), res3.persons[5].errors.join(";"));

// --- 8. ZIP：结构、条目数、CRC、解包内容 ---
const meta = { company: "示例科技有限公司", month: "2026-11" };
const okPersons = res.persons.filter((p) => p.ok);
const files = okPersons.map((p, i) => ({
  name: String(i + 1).padStart(2, "0") + "-" + p.name + "-2026-11工资条.html",
  content: P.slipHTML(p, meta),
}));
const zip = P.buildZip(files);
t("ZIP 以 PK 开头", zip[0] === 0x50 && zip[1] === 0x4b);
const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
const eocd = zip.length - 22;
t("ZIP 结束记录签名正确", dv.getUint32(eocd, true) === 0x06054b50);
t("ZIP 条目数 = 4", dv.getUint16(eocd + 8, true) === 4);
// 解第一个条目（STORE 无压缩，直接取数据比对 CRC 与内容）
const lhSig = dv.getUint32(0, true);
t("ZIP 首个本地文件头签名正确", lhSig === 0x04034b50);
const nameLen = dv.getUint16(26, true), extraLen = dv.getUint16(28, true);
const dataLen = dv.getUint32(18, true), storedCrc = dv.getUint32(14, true);
const dataStart = 30 + nameLen + extraLen;
const data = zip.slice(dataStart, dataStart + dataLen);
t("ZIP 首条目 CRC 与内容一致", P.crc32(data) === storedCrc);
const firstText = new TextDecoder().decode(data);
t("ZIP 首个工资条含姓名与实发", firstText.includes("张伟") && firstText.includes("8,300.00"), firstText.slice(0, 120));

// --- 9. 工资条 HTML 与核对表 ---
const slip = P.slipHTML(res.persons[0], meta);
t("工资条含公司/月份/姓名", slip.includes("示例科技有限公司") && slip.includes("2026-11") && slip.includes("张伟"));
const csv = P.checkCSV(res.persons);
t("核对表 6 行（表头+5人）", csv.split("\n").length === 6);
t("核对表陈静行标不通过", csv.split("\n").some((l) => l.includes("陈静") && l.includes("不通过")));
t("核对表含 BOM", csv.charCodeAt(0) === 0xfeff);

// --- 10. 表末汇总行自动跳过，不给“合计”生成工资条 ---
const rows4 = csvRows.slice(1).map((r) => r.slice());
rows4.push(["合计", "", "27900", "8200", "6100", "2000", "3550", "2600", "1100", "44200", "7250", "36900"]);
const res4 = P.verifyRows(columns, rows4);
t("汇总行不算人（仍 5 人）", res4.persons.length === 5, String(res4.persons.length));
t("汇总行记入 skipped", res4.skipped.length === 1 && res4.skipped[0].name === "合计", JSON.stringify(res4.skipped));
t("汇总行不影响通过/有误数", res4.okCount === 4 && res4.errCount === 1);
t("“本月合计：”也认作汇总行", P.isSummaryName("本月合计：") === true);
t("普通姓名不误判为汇总行", P.isSummaryName("何小计") === false && P.isSummaryName("张伟") === false);

// --- 11. 表头上方标题行自动跳过（公司名+月份一行 / 双层表头） ---
const titled = [["示例科技有限公司 2026年11月工资表"], ...csvRows];
const split1 = P.splitTable(titled, true);
t("标题行被跳过、真表头被找到", split1.titleRows === 1 && split1.headers[0] === "姓名", JSON.stringify(split1.titleRows));
t("带标题行验算仍 5 人 4 通过 1 有误", (() => {
  const cols = split1.headers.map((h) => ({ header: h, role: P.guessRole(h, []) }));
  const r = P.verifyRows(cols, split1.dataRows);
  return r.persons.length === 5 && r.okCount === 4 && r.errCount === 1;
})());
const twoLayer = [["", "", "应发项目", "", "", "", "扣款项目", "", "", "", "", ""], ...csvRows];
t("双层表头的分组行被跳过", P.splitTable(twoLayer, true).titleRows === 1);
t("无标题行时表头就是第一行", P.splitTable(csvRows, true).titleRows === 0);
t("认不出表头时退回第一行（不乱跳）", P.findHeaderRow([["甲", "乙"], ["1", "2"]]) === 0);
t("无表头模式不跳行", P.splitTable(csvRows.slice(1), false).dataRows.length === 5);

// --- 12. 真实工资表金额写法：占位符、全角、负数扣款、常见列名 ---
t("parseMoney “-”占位算 0 不报错", P.parseMoney("-").valid && P.parseMoney("-").empty);
t("parseMoney “—”占位算 0 不报错", P.parseMoney("—").valid && P.parseMoney("—").empty);
t("parseMoney 全角数字 ６０００ = 600000 分", P.parseMoney("６０００").cents === 600000);
t("parseMoney 6000元 = 600000 分", P.parseMoney("6000元").cents === 600000);
t("parseMoney -800 仍是负数（不是占位）", P.parseMoney("-800").cents === -80000);
t("养老保险/医疗保险认作扣款", P.guessRole("养老保险", []) === "deduct" && P.guessRole("医疗保险", []) === "deduct");
t("应扣合计认作扣款合计", P.guessRole("应扣合计", []) === "deductTotal");
t("实领工资认作实发", P.guessRole("实领工资", []) === "net");
const negCols = ["姓名", "基本工资", "养老保险", "应发合计", "应扣合计", "实发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const negRes = P.verifyRows(negCols, [["赵六", "6000", "-800", "6000", "-800", "5200"],
                                     ["钱七", "6000", "—", "6000", "-", "6000"]]);
t("扣款写负数、占位符 0 的两行都验算通过", negRes.okCount === 2 && negRes.errCount === 0,
  JSON.stringify(negRes.persons.map((p) => p.errors)));
t("负数扣款在工资条上只显示一个负号", P.slipHTML(negRes.persons[0], meta).includes("-800.00")
  && !P.slipHTML(negRes.persons[0], meta).includes("--800"));

// --- 13. 部门/备注显示在条上；分组行/空行跳过 ---
t("部门/岗位名称认作部门，岗位工资仍是应发", P.guessRole("部门", []) === "dept"
  && P.guessRole("岗位", []) === "dept" && P.guessRole("岗位工资", []) === "income");
t("备注认作备注角色", P.guessRole("备注", []) === "note");
const deptCols = ["姓名", "部门", "基本工资", "社保", "实发", "备注"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const deptRes = P.verifyRows(deptCols, [
  ["销售部", "", "", "", "", ""],
  ["孙八", "销售部", "6000", "800", "5200", "含补发上月绩效"],
  ["", "", "", "", "", ""],
  ["周九", "技术部", "7000", "900", "6100", ""],
]);
t("分组行与空行被跳过、只剩 2 人", deptRes.persons.length === 2 && deptRes.skipped.length === 2,
  JSON.stringify([deptRes.persons.length, deptRes.skipped]));
t("带部门备注的两行验算通过", deptRes.okCount === 2 && deptRes.errCount === 0,
  JSON.stringify(deptRes.persons.map((p) => p.errors)));
const deptSlip = P.slipHTML(deptRes.persons[0], meta);
t("工资条显示部门与备注", deptSlip.includes("销售部") && deptSlip.includes("含补发上月绩效"));
t("核对表含部门列", P.checkCSV(deptRes.persons).split("\n")[1].includes("销售部"));

// --- 14. 打印分页（每页 1/2/3 张）与默认月份 ---
t("每页1张：除最后一张外每张后换页", P.isPageBreak(0, 1, 4) && P.isPageBreak(2, 1, 4) && !P.isPageBreak(3, 1, 4));
t("每页2张：4人只在第2张后换页、无空白尾页", !P.isPageBreak(0, 2, 4) && P.isPageBreak(1, 2, 4)
  && !P.isPageBreak(2, 2, 4) && !P.isPageBreak(3, 2, 4));
t("每页3张：7人在第3、6张后换页", P.isPageBreak(2, 3, 7) && P.isPageBreak(5, 3, 7) && !P.isPageBreak(6, 3, 7));
t("只有1人时任何排版都不换页", !P.isPageBreak(0, 1, 1) && !P.isPageBreak(0, 3, 1));
t("默认月份为当月 YYYY-MM", P.defaultMonth(new Date(2026, 11, 15)) === "2026-12"
  && P.defaultMonth(new Date(2027, 0, 3)) === "2027-01");

// --- 15. 实发金额大写（人民币大写） ---
t("大写 8300.00 = 捌仟叁佰元整", P.amountWords(830000) === "捌仟叁佰元整", P.amountWords(830000));
t("大写 0 = 零元整", P.amountWords(0) === "零元整", P.amountWords(0));
t("大写 10010 = 壹万零壹拾元整", P.amountWords(1001000) === "壹万零壹拾元整", P.amountWords(1001000));
t("大写 10001 = 壹万零壹元整", P.amountWords(1000100) === "壹万零壹元整", P.amountWords(1000100));
t("大写 11000 = 壹万壹仟元整（相邻非零不补零）", P.amountWords(1100000) === "壹万壹仟元整", P.amountWords(1100000));
t("大写 1001000 = 壹佰万零壹仟元整（万位为零要补）", P.amountWords(100100000) === "壹佰万零壹仟元整", P.amountWords(100100000));
t("大写 1234567.89 角分齐全", P.amountWords(123456789) === "壹佰贰拾叁万肆仟伍佰陆拾柒元捌角玖分", P.amountWords(123456789));
t("大写 10.05 = 壹拾元零伍分", P.amountWords(1005) === "壹拾元零伍分", P.amountWords(1005));
t("大写 10.50 = 壹拾元伍角整", P.amountWords(1050) === "壹拾元伍角整", P.amountWords(1050));
t("工资条含实发大写", slip.includes("捌仟叁佰元整"));

// --- 16. Excel (.xlsx) 本地解析：共享字符串/数字/公式缓存/稀疏单元格 + 真 deflate ---
import zlib from "node:zlib";
const xlsxShared = ["姓名", "基本工资", "社保", "实发", "张伟", "陈静"];
const xlsxSheet = `<?xml version="1.0"?><worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>
<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>6000</v></c><c r="C2"><v>800</v></c><c r="D2"><f>B2-C2</f><v>5200</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>陈静</t></is></c><c r="B3"><v>6000</v></c><c r="D3"><v>5150</v></c></row>
</sheetData></worksheet>`;
const xlsxFiles = [
  { name: "xl/workbook.xml", content: `<workbook xmlns:r="urn:x"><sheets><sheet name="工资表" sheetId="1" r:id="rId1"/></sheets></workbook>` },
  { name: "xl/_rels/workbook.xml.rels", content: `<Relationships><Relationship Id="rId1" Type="urn:worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
  { name: "xl/sharedStrings.xml", content: `<sst>${xlsxShared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>` },
  { name: "xl/worksheets/sheet1.xml", content: xlsxSheet },
];
// STORE 方式（buildZip）先测结构解析
const storeRows = await P.readXlsx(P.buildZip(xlsxFiles));
t("xlsx 表头解析正确", eq(storeRows[0], ["姓名", "基本工资", "社保", "实发"]), JSON.stringify(storeRows[0]));
t("xlsx 公式单元格取缓存值", storeRows[1][3] === "5200", JSON.stringify(storeRows[1]));
t("xlsx inlineStr 与稀疏单元格（缺社保列补空）", eq(storeRows[2], ["陈静", "6000", "", "5150"]), JSON.stringify(storeRows[2]));
// 真 deflate 压缩（真实 Excel 的方式），注入 zlib 解压验证同一条路径
function buildDeflateZip(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameB = Buffer.from(f.name), raw = Buffer.from(f.content);
    const comp = zlib.deflateRawSync(raw), crc = P.crc32(new Uint8Array(raw));
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameB.length, 26);
    chunks.push(lh, nameB, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameB.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, nameB);
    offset += 30 + nameB.length + comp.length;
  }
  const centralSize = central.reduce((a, c) => a + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10); end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...chunks, ...central, end]));
}
const deflateRows = await P.readXlsx(buildDeflateZip(xlsxFiles),
  async (data) => new Uint8Array(zlib.inflateRawSync(Buffer.from(data))));
t("xlsx deflate 压缩包解析一致", eq(deflateRows, storeRows), JSON.stringify(deflateRows));
// 解析结果走完整验算：张伟通过，陈静实发对不上被拦
const xCols = deflateRows[0].map((h) => ({ header: h, role: P.guessRole(h, []) }));
const xRes = P.verifyRows(xCols, deflateRows.slice(1));
t("xlsx 数据验算 1 通过 1 拦住", xRes.okCount === 1 && xRes.errCount === 1
  && xRes.persons[1].errors.some((e) => e.includes("实发不符")),
  JSON.stringify(xRes.persons.map((p) => p.errors)));
t("rowsToTsv 可被 parseDelimited 读回", eq(P.parseDelimited(P.rowsToTsv(deflateRows))[0], deflateRows[0]));
let xlsxErr = false;
try { await P.readXlsx(new TextEncoder().encode("not a zip")); } catch (e) { xlsxErr = true; }
t("非 xlsx 文件报错不崩", xlsxErr);

// --- 17. Excel 多工作表：封面排第一、工资表排第二，默认选工资表，可切换 ---
const coverSheet = `<?xml version="1.0"?><worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>本月工资说明</t></is></c></row>
</sheetData></worksheet>`;
const multiFiles = [
  // 属性顺序故意打乱、Target 用绝对路径，验证不假设顺序/写法
  { name: "xl/workbook.xml", content: `<workbook xmlns:r="urn:x"><sheets><sheet r:id="rId2" sheetId="2" name="封面说明"/><sheet name="12月工资表" r:id="rId1" sheetId="1"/><sheet name="考勤&amp;加班" sheetId="3" r:id="rId3"/></sheets></workbook>` },
  { name: "xl/_rels/workbook.xml.rels", content: `<Relationships><Relationship Target="/xl/worksheets/sheet1.xml" Id="rId1"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/><Relationship Target="worksheets/sheet3.xml" Id="rId3"/></Relationships>` },
  { name: "xl/sharedStrings.xml", content: `<sst>${xlsxShared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>` },
  { name: "xl/worksheets/sheet1.xml", content: xlsxSheet },
  { name: "xl/worksheets/sheet2.xml", content: coverSheet },
  { name: "xl/worksheets/sheet3.xml", content: coverSheet },
];
const multiZip = P.buildZip(multiFiles);
const sheetList = await P.listXlsxSheets(multiZip);
t("多工作表清单按 workbook 顺序", eq(sheetList.map((s) => s.name), ["封面说明", "12月工资表", "考勤&加班"]),
  JSON.stringify(sheetList));
t("多工作表路径解析（绝对/相对 Target）", eq(sheetList.map((s) => s.path),
  ["xl/worksheets/sheet2.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet3.xml"]),
  JSON.stringify(sheetList.map((s) => s.path)));
t("默认优先选名字带工资的表", P.pickSheetIndex(sheetList) === 1);
t("没有工资字样时选第一张", P.pickSheetIndex([{ name: "Sheet1" }, { name: "Sheet2" }]) === 0);
const defaultRows = await P.readXlsx(multiZip);
t("readXlsx 默认读工资表不是封面", eq(defaultRows[0], ["姓名", "基本工资", "社保", "实发"]),
  JSON.stringify(defaultRows[0]));
const coverRows = await P.readXlsx(multiZip, undefined, sheetList[0].path);
t("readXlsx 可指定切换到封面表", coverRows[0][0] === "本月工资说明", JSON.stringify(coverRows[0]));
const singleList = await P.listXlsxSheets(P.buildZip(xlsxFiles));
t("单工作表清单只有一张", singleList.length === 1 && singleList[0].name === "工资表",
  JSON.stringify(singleList));

// --- 18. 敏感列自动忽略（身份证/银行卡/账号不进工资条） ---
t("身份证编号不被误认成工号", P.guessRole("身份证编号", []) === "ignore"
  && P.guessRole("身份证号", []) === "ignore");
t("银行卡/工资卡/开户行默认忽略", P.guessRole("银行卡号", []) === "ignore"
  && P.guessRole("工资卡号", []) === "ignore" && P.guessRole("开户银行", []) === "ignore");
t("社保/公积金账号不被误认成扣款", P.guessRole("社保账号", []) === "ignore"
  && P.guessRole("公积金账号", []) === "ignore" && P.guessRole("社保卡号", []) === "ignore");
t("手机号/联系电话/邮箱/住址默认忽略", P.guessRole("手机号", []) === "ignore"
  && P.guessRole("联系电话", []) === "ignore" && P.guessRole("电子邮箱", []) === "ignore"
  && P.guessRole("家庭住址", []) === "ignore");
t("电话补贴仍是应发、社保仍是扣款（不误伤）", P.guessRole("电话补贴", []) === "income"
  && P.guessRole("社保", []) === "deduct" && P.guessRole("公积金", []) === "deduct");
const sensCols = ["姓名", "工号", "身份证编号", "银行卡号", "基本工资", "社保", "实发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const sensRes = P.verifyRows(sensCols, [["吴十", "009", "110101199001011234", "6222020200012345678", "6000", "800", "5200"]]);
t("带敏感列的一行验算通过且工号是真工号", sensRes.okCount === 1 && sensRes.persons[0].code === "009",
  JSON.stringify(sensRes.persons[0].errors));
const sensSlip = P.slipHTML(sensRes.persons[0], meta);
t("工资条不含身份证号与银行卡号", !sensSlip.includes("110101199001011234")
  && !sensSlip.includes("6222020200012345678"));
t("核对表不含身份证号与银行卡号", !P.checkCSV(sensRes.persons).includes("110101199001011234")
  && !P.checkCSV(sensRes.persons).includes("6222020200012345678"));

// --- 19. 考勤信息列只显示不算钱（请假天数/加班小时不带偏验算） ---
t("请假天数/迟到次数认作考勤信息不是扣款", P.guessRole("请假天数", []) === "info"
  && P.guessRole("迟到次数", []) === "info" && P.guessRole("缺勤天数", []) === "info");
t("加班小时/出勤天数/绩效系数认作考勤信息不是应发", P.guessRole("加班小时", []) === "info"
  && P.guessRole("出勤天数", []) === "info" && P.guessRole("应出勤天数", []) === "info"
  && P.guessRole("绩效系数", []) === "info");
t("加班费/请假扣款/小时工资仍是钱（不误伤）", P.guessRole("加班费", []) === "income"
  && P.guessRole("请假扣款", []) === "deduct" && P.guessRole("小时工资", []) === "income");
const infoCols = ["姓名", "应出勤天数", "实际出勤", "请假天数", "加班小时", "基本工资", "加班费", "社保", "应发合计", "扣款合计", "实发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const infoRes = P.verifyRows(infoCols, [["郑十一", "22", "20", "2", "10", "6000", "500", "800", "6500", "800", "5700"]]);
t("带考勤列的一行验算通过（天数/小时不进金额）", infoRes.okCount === 1 && infoRes.errCount === 0,
  JSON.stringify(infoRes.persons[0].errors));
t("考勤信息记入 infoItems", infoRes.persons[0].infoItems.length === 4
  && infoRes.persons[0].infoItems.some((it) => it.label === "请假天数" && it.value === "2"),
  JSON.stringify(infoRes.persons[0].infoItems));
const infoSlip = P.slipHTML(infoRes.persons[0], meta);
t("工资条显示考勤信息且实发正确", infoSlip.includes("出勤天数") && infoSlip.includes("请假天数")
  && infoSlip.includes("5,700.00"));
t("手动改成考勤信息角色也生效", P.resolveRole("自定义列", [], {"自定义列":"info"}) === "info");

// --- 20. 简化总表：只有合计没明细 / 缺一侧（不拿 0 对合计误标红） ---
const totalsCols = ["姓名", "工号", "应发合计", "扣款合计", "实发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const totalsRes = P.verifyRows(totalsCols, [["周一", "101", "8000", "800", "7200"], ["吴二", "102", "8000", "800", "7100"]]);
t("只有合计没明细：对的通过、实发错的仍标红", totalsRes.okCount === 1 && totalsRes.errCount === 1
  && totalsRes.persons[1].errors.some((e) => e.includes("实发不符")),
  JSON.stringify(totalsRes.persons.map((p) => p.errors)));
t("只有合计时条上三数齐全且不标推算", (() => { const s = P.slipHTML(totalsRes.persons[0], meta);
  return s.includes("8,000.00") && s.includes("-800.00") && s.includes("7,200.00") && !s.includes("推算"); })());
const noDeductCols = ["姓名", "应发合计", "实发"].map((h) => ({ header: h, role: P.guessRole(h, []) }));
const noDeductRes = P.verifyRows(noDeductCols, [["郑三", "8000", "7200"]]);
t("只有应发+实发：不标红但提醒无法验算", noDeductRes.okCount === 1
  && noDeductRes.persons[0].warnings.some((w) => w.includes("无法验算")),
  JSON.stringify(noDeductRes.persons[0]));
t("缺扣款侧时扣款合计推算补齐并标注", (() => { const s = P.slipHTML(noDeductRes.persons[0], meta);
  return s.includes("扣款合计（推算）") && s.includes("-800.00") && !s.includes("-0.00"); })());
const netOnlyCols = ["姓名", "实发"].map((h) => ({ header: h, role: P.guessRole(h, []) }));
const netOnlyRes = P.verifyRows(netOnlyCols, [["王四", "7200"]]);
t("只有实发：通过+提醒，条上不印假的合计行", netOnlyRes.okCount === 1
  && netOnlyRes.persons[0].warnings.length === 1
  && !P.slipHTML(netOnlyRes.persons[0], meta).includes("应发合计"),
  JSON.stringify(netOnlyRes.persons[0].warnings));
const blankItemCols = ["姓名", "基本工资", "应发合计", "扣款合计", "实发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const blankItemRes = P.verifyRows(blankItemCols, [["冯五", "", "8000", "800", "7200"]]);
t("明细列在但整行空白仍报错（不被简化逻辑放过）", blankItemRes.errCount === 1
  && blankItemRes.persons[0].errors.some((e) => e.includes("应发合计不符")),
  JSON.stringify(blankItemRes.persons[0].errors));
t("核对表缺一侧时推算值入表", P.checkCSV(noDeductRes.persons).includes("8,000.00,800.00,7,200.00"),
  P.checkCSV(noDeductRes.persons));

// --- 21. 合计列别名：应发金额/扣款金额/工资总额/税后工资等 ---
t("应发金额/扣款金额认作合计不认作明细",
  P.guessRole("应发金额", []) === "incomeTotal" && P.guessRole("扣款金额", []) === "deductTotal"
  && P.guessRole("本月应发金额", []) === "incomeTotal");
t("工资总额/税前工资/应得合计认作应发合计",
  P.guessRole("工资总额", []) === "incomeTotal" && P.guessRole("税前工资", []) === "incomeTotal"
  && P.guessRole("应得合计", []) === "incomeTotal");
t("税后工资/到账金额认作实发",
  P.guessRole("税后工资", []) === "net" && P.guessRole("到账金额", []) === "net");
t("其他扣款金额仍是扣款明细不误认合计", P.guessRole("其他扣款金额", []) === "deduct");
t("员工/职工认作姓名列、员工ID认作工号",
  P.guessRole("员工", []) === "name" && P.guessRole("职工", []) === "name"
  && P.guessRole("员工ID", []) === "code");
const aliasCols = ["员工", "基本工资", "绩效奖金", "社保", "应发金额", "扣款金额", "税后工资"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const aliasRes = P.verifyRows(aliasCols, [
  ["孙六", "6000", "2000", "800", "8000", "800", "7200"],
  ["李七", "6000", "2000", "800", "8000", "800", "7100"],
]);
t("别名合计表：对的通过、实发错的标红（合计不重复进账）",
  aliasRes.okCount === 1 && aliasRes.errCount === 1
  && aliasRes.persons[1].errors.some((e) => e.includes("实发不符")),
  JSON.stringify(aliasRes.persons.map((p) => p.errors)));

// --- 22. 表头带排版空格/换行/BOM：姓 名、应发 合计、实 发 ---
t("空格表头认得出姓名/合计/实发",
  P.guessRole("姓 名", []) === "name" && P.guessRole("应发 合计", []) === "incomeTotal"
  && P.guessRole("实 发", []) === "net" && P.guessRole("岗 位", []) === "dept");
t("换行/全角空格表头认得出",
  P.guessRole("应发\n合计", []) === "incomeTotal" && P.guessRole("基本　工资", []) === "income"
  && P.guessRole("扣款\t合计", []) === "deductTotal");
t("BOM 首列表头认得出姓名", P.guessRole("\uFEFF姓名", []) === "name");
t("敏感列带空格仍先拦下", P.guessRole("身份证 编号", []) === "ignore");
t("记住的映射跨空格写法命中",
  P.resolveRole("实发", [], {"实 发":"ignore"}) === "ignore"
  && P.resolveRole("实 发", [], {"实发":"net"}) === "net");
const spacedCols = ["姓 名", "基本 工资", "社 保", "应发 合计", "扣款 合计", "实 发"]
  .map((h) => ({ header: h, role: P.guessRole(h, []) }));
const spacedRes = P.verifyRows(spacedCols, [
  ["孙六", "6000", "800", "6000", "800", "5200"],
  ["李七", "6000", "800", "6000", "800", "5100"],
]);
t("空格表头整表：对的通过、实发错的标红",
  spacedRes.okCount === 1 && spacedRes.errCount === 1
  && spacedRes.persons[1].errors.some((e) => e.includes("实发不符")),
  JSON.stringify(spacedRes.persons.map((p) => p.errors)));

console.log("\n共 " + (pass + fail) + " 项，通过 " + pass + "，失败 " + fail);
process.exit(fail ? 1 : 0);
