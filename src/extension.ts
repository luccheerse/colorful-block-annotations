import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";

function newAnnotationId(): string {
  return crypto.randomBytes(16).toString("hex");
}

/** Stored annotation (lines are 0-based; endLine inclusive). */
export interface BlockAnnotation {
  id: string;
  /** Workspace-relative posix path */
  file: string;
  startLine: number;
  endLine: number;
  text: string;
}

interface StoredFile {
  annotations: BlockAnnotation[];
}

interface StoredRoot {
  version: 1;
  files: Record<string, StoredFile>;
}

const STORAGE_RELATIVE = ".vscode/block-annotations.json";
/** Workspace state: annotation ids whose inline CodeLens preview is dismissed (hover still works). */
const HIDDEN_INLINE_KEY = "blockAnnotations.hiddenInlineIds";

const PALETTE = [
  { bg: "rgba(220, 53, 69, 0.18)", border: "#dc3545", ruler: "rgba(220, 53, 69, 0.85)" },
  { bg: "rgba(253, 126, 20, 0.18)", border: "#fd7e14", ruler: "rgba(253, 126, 20, 0.85)" },
  { bg: "rgba(255, 193, 7, 0.22)", border: "#ffc107", ruler: "rgba(255, 193, 7, 0.88)" },
  { bg: "rgba(40, 167, 69, 0.18)", border: "#28a745", ruler: "rgba(40, 167, 69, 0.85)" },
  { bg: "rgba(23, 162, 184, 0.18)", border: "#17a2b8", ruler: "rgba(23, 162, 184, 0.85)" },
  { bg: "rgba(0, 123, 255, 0.18)", border: "#007bff", ruler: "rgba(0, 123, 255, 0.85)" },
  { bg: "rgba(111, 66, 193, 0.18)", border: "#6f42c1", ruler: "rgba(111, 66, 193, 0.85)" },
  { bg: "rgba(232, 62, 140, 0.18)", border: "#e83e8c", ruler: "rgba(232, 62, 140, 0.85)" },
];

const INLINE_PREVIEW_MAX = 160;

function posixRelative(workspaceRoot: vscode.Uri, file: vscode.Uri): string {
  const rel = path.relative(workspaceRoot.fsPath, file.fsPath);
  return rel.split(path.sep).join("/");
}

/** 当前文件相对于「包含它的」工作区文件夹的路径；不在任何工作区根内时为 undefined。 */
function workspaceRelativePath(file: vscode.Uri): string | undefined {
  if (file.scheme !== "file") {
    return undefined;
  }
  const wf = vscode.workspace.getWorkspaceFolder(file);
  if (!wf) {
    return undefined;
  }
  return posixRelative(wf.uri, file);
}

function hashColorIndex(id: string): number {
  const h = crypto.createHash("sha256").update(id).digest();
  return h[0]! % PALETTE.length;
}

function inlinePreviewTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= INLINE_PREVIEW_MAX) {
    return oneLine;
  }
  return `${oneLine.slice(0, INLINE_PREVIEW_MAX)}…`;
}

/** 0-based 行首在 `text` 中的 UTF-16 偏移。 */
function lineStartOffset(text: string, line: number): number {
  if (line <= 0) {
    return 0;
  }
  let idx = 0;
  for (let i = 0; i < line; i++) {
    const nl = text.indexOf("\n", idx);
    if (nl < 0) {
      return text.length;
    }
    idx = nl + 1;
  }
  return idx;
}

/** 行 `endLine` 整行（含行尾换行）之后的第一个偏移，即半开区间右端点。 */
function lineExclusiveEndOffset(text: string, endLine: number): number {
  return lineStartOffset(text, endLine + 1);
}

/** 半开区间 [0, off) 内换行数 = 所在 0-based 行号。 */
function offsetToLine(text: string, off: number): number {
  const o = Math.max(0, Math.min(off, text.length));
  let line = 0;
  for (let i = 0; i < o; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

/**
 * 将替换 [ro, ro+rl) 为 `ins` 之后，原偏移 p 在新串中的位置（与 VS Code 文档 UTF-16 一致）。
 */
function mapOffsetAfterEdit(p: number, ro: number, rl: number, ins: string): number {
  const re = ro + rl;
  const insL = ins.length;
  const d = insL - rl;
  if (p < ro) {
    return p;
  }
  if (p >= re) {
    return p + d;
  }
  return ro + Math.min(p - ro, insL);
}

function lineBlockToHalfOpenOffsets(text: string, startLine: number, endLine: number): [number, number] {
  const sl = Math.max(0, Math.min(startLine, endLine));
  const el = Math.max(sl, Math.max(startLine, endLine));
  const a0 = lineStartOffset(text, sl);
  const a1 = lineExclusiveEndOffset(text, el);
  return [a0, Math.max(a0, a1)];
}

function halfOpenOffsetsToLineBlock(
  text: string,
  a0: number,
  a1: number
): { startLine: number; endLine: number } | undefined {
  const len = text.length;
  const x0 = Math.max(0, Math.min(a0, len));
  const x1 = Math.max(x0, Math.min(a1, len));
  if (x1 <= x0) {
    return undefined;
  }
  const startLine = offsetToLine(text, x0);
  const endLine = offsetToLine(text, x1 - 1);
  return { startLine, endLine: Math.max(startLine, endLine) };
}

/** 使用 Webview 多行编辑：Enter / Shift+Enter 换行；Ctrl+Enter 或「保存」提交（避免内置 InputBox 在 Cursor 下 Enter 误提交）。 */
async function editTextInWebviewPanel(title: string, initial: string): Promise<string | undefined> {
  const panel = vscode.window.createWebviewPanel(
    "blockAnnotations.edit",
    title,
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );

  const nonce =
    Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

  panel.webview.html = `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 12px; color: var(--vscode-foreground); }
textarea { width: 100%; height: 300px; box-sizing: border-box; resize: vertical;
  background: var(--vscode-input-background); color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border); padding: 8px; line-height: 1.45; }
.hint { font-size: 12px; opacity: 0.9; margin-bottom: 10px; line-height: 1.45; }
.btns { margin-top: 10px; }
button { padding: 6px 14px; cursor: pointer; }
</style></head><body>
<div class="hint">Enter、Shift+Enter：换行<br>Ctrl+Enter（Mac：Cmd+Enter）或「保存」：提交 · 「取消」关闭</div>
<textarea id="t" spellcheck="false"></textarea>
<div class="btns"><button id="save">保存</button> <button id="cancel">取消</button></div>
<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  var initial = ${JSON.stringify(initial)};
  var ta = document.getElementById('t');
  ta.value = initial;
  ta.focus();
  ta.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      vscode.postMessage({ type: 'save', text: ta.value });
    }
  });
  document.getElementById('save').onclick = function() {
    vscode.postMessage({ type: 'save', text: ta.value });
  };
  document.getElementById('cancel').onclick = function() {
    vscode.postMessage({ type: 'cancel' });
  };
})();
</script>
</body></html>`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const sub = panel.webview.onDidReceiveMessage(
      (msg: { type?: string; text?: string }) => {
        if (msg.type === "save" && typeof msg.text === "string") {
          sub.dispose();
          finish(msg.text);
          panel.dispose();
          return;
        }
        if (msg.type === "cancel") {
          sub.dispose();
          finish(undefined);
          panel.dispose();
        }
      }
    );

    panel.onDidDispose(() => {
      sub.dispose();
      finish(undefined);
    });
  });
}

export function activate(context: vscode.ExtensionContext): void {
  const decorationTypes: vscode.TextEditorDecorationType[] = PALETTE.map((c) =>
    vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: c.bg,
      overviewRulerColor: c.ruler,
      overviewRulerLane: vscode.OverviewRulerLane.Full,
      borderStyle: "solid",
      borderWidth: "0 0 0 4px",
      borderColor: c.border,
    })
  );

  const codeLensEmitter = new vscode.EventEmitter<void>();
  context.subscriptions.push(codeLensEmitter);
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((d) => {
      if (d.uri.scheme === "file") {
        docTextCache.set(d.uri.toString(), d.getText());
      }
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      docTextCache.delete(d.uri.toString());
    }),
    new vscode.Disposable(() => {
      if (persistTimer !== undefined) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
    })
  );

  let root: StoredRoot = { version: 1, files: {} };

  /** 与 VS Code 文档一致的 UTF-16 快照，用于在 contentChanges 中还原编辑前缓冲并映射行号。 */
  const docTextCache = new Map<string, string>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;

  function getAnnotationsForUri(docUri: vscode.Uri): BlockAnnotation[] {
    const primary = workspaceRelativePath(docUri);
    if (primary !== undefined) {
      const hit = root.files[primary]?.annotations;
      if (hit !== undefined) {
        return hit;
      }
    }
    const wf0 = vscode.workspace.workspaceFolders?.[0];
    if (wf0 && docUri.scheme === "file") {
      const legacy = posixRelative(wf0.uri, docUri);
      if (legacy !== primary) {
        const hit = root.files[legacy]?.annotations;
        if (hit !== undefined) {
          return hit;
        }
      }
    }
    return [];
  }

  /** 写入规范路径键；若存在旧版 workspaceFolders[0] 下的重复键则删除以免分叉。 */
  function setAnnotationsForUri(docUri: vscode.Uri, list: BlockAnnotation[]): void {
    const rel = workspaceRelativePath(docUri);
    if (!rel) {
      return;
    }
    setAnnotationsForPath(rel, list);
    const wf0 = vscode.workspace.workspaceFolders?.[0];
    if (wf0) {
      const legacy = posixRelative(wf0.uri, docUri);
      if (legacy !== rel && root.files[legacy]) {
        delete root.files[legacy];
      }
    }
  }

  function getHiddenInlineIds(): Set<string> {
    return new Set(context.workspaceState.get<string[]>(HIDDEN_INLINE_KEY, []));
  }

  async function saveHiddenInlineIds(ids: Set<string>): Promise<void> {
    await context.workspaceState.update(HIDDEN_INLINE_KEY, [...ids]);
  }

  async function removeIdsFromHiddenInline(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const hidden = getHiddenInlineIds();
    let changed = false;
    for (const id of ids) {
      if (hidden.delete(id)) {
        changed = true;
      }
    }
    if (changed) {
      await saveHiddenInlineIds(hidden);
    }
  }

  async function workspaceStorageUri(): Promise<vscode.Uri | undefined> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      return undefined;
    }
    return vscode.Uri.joinPath(folder.uri, STORAGE_RELATIVE);
  }

  async function load(): Promise<void> {
    const uri = await workspaceStorageUri();
    if (!uri) {
      root = { version: 1, files: {} };
      return;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const text = Buffer.from(bytes).toString("utf8");
      const parsed = JSON.parse(text) as StoredRoot;
      if (parsed?.version === 1 && parsed.files && typeof parsed.files === "object") {
        root = parsed;
      } else {
        root = { version: 1, files: {} };
      }
    } catch {
      root = { version: 1, files: {} };
    }
  }

  async function save(): Promise<void> {
    const uri = await workspaceStorageUri();
    if (!uri) {
      vscode.window.showWarningMessage("Block Annotations: open a workspace folder to save.");
      return;
    }
    const data = Buffer.from(JSON.stringify(root, null, 2), "utf8");
    await vscode.workspace.fs.writeFile(uri, data);
  }

  function schedulePersist(): void {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
    }
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      void save();
    }, 400);
  }

  function getAnnotationsForPath(rel: string): BlockAnnotation[] {
    return root.files[rel]?.annotations ?? [];
  }

  function setAnnotationsForPath(rel: string, list: BlockAnnotation[]): void {
    if (list.length === 0) {
      delete root.files[rel];
    } else {
      root.files[rel] = { annotations: list };
    }
  }

  function mergeAnnotationsById(a: BlockAnnotation[], b: BlockAnnotation[]): BlockAnnotation[] {
    const byId = new Map<string, BlockAnnotation>();
    for (const x of a) {
      byId.set(x.id, x);
    }
    for (const x of b) {
      byId.set(x.id, { ...x });
    }
    return [...byId.values()].sort(
      (x, y) => x.startLine - y.startLine || x.endLine - y.endLine
    );
  }

  /**
   * 在资源管理器重命名文件/文件夹后，把 JSON 里仍指向旧相对路径的条目迁到新路径。
   * （在 VS Code 外 mv/cp 的，扩展收不到事件，需手动改 JSON 或重新添加批注。）
   */
  function migrateStoredPathsAfterRename(oldRel: string, newRel: string): boolean {
    if (oldRel === newRel) {
      return false;
    }
    const keys = Object.keys(root.files);
    const pairs: { from: string; to: string }[] = [];
    for (const k of keys) {
      if (k === oldRel) {
        pairs.push({ from: k, to: newRel });
      } else if (k.startsWith(oldRel + "/")) {
        pairs.push({ from: k, to: newRel + k.slice(oldRel.length) });
      }
    }
    if (pairs.length === 0) {
      return false;
    }
    pairs.sort((a, b) => b.from.length - a.from.length);
    for (const { from, to } of pairs) {
      const moved = root.files[from];
      if (!moved) {
        continue;
      }
      delete root.files[from];
      const relinked = moved.annotations.map((ann) => ({ ...ann, file: to }));
      const existing = root.files[to]?.annotations ?? [];
      const combined = mergeAnnotationsById(existing, relinked);
      setAnnotationsForPath(to, combined);
    }
    return true;
  }

  function rangesOverlap(
    a0: number,
    a1: number,
    b0: number,
    b1: number
  ): boolean {
    return a0 <= b1 && b0 <= a1;
  }

  function refreshCodeLenses(): void {
    codeLensEmitter.fire();
  }

  /** CodeLens 有时会把 arguments 整段当成第一个参数传入 */
  function parseCodeLensArgs(args: unknown[]): { id?: string; uriStr?: string } {
    if (args.length === 1 && Array.isArray(args[0])) {
      const a = args[0] as unknown[];
      return {
        id: typeof a[0] === "string" ? a[0] : undefined,
        uriStr: typeof a[1] === "string" ? a[1] : undefined,
      };
    }
    return {
      id: typeof args[0] === "string" ? args[0] : undefined,
      uriStr: typeof args[1] === "string" ? args[1] : undefined,
    };
  }

  /** 尽量弹出与鼠标悬停相同的编辑器 Hover（由 HoverProvider 提供内容）。失败时退回 QuickPick。 */
  async function revealAndShowAnnotationHover(
    editor: vscode.TextEditor,
    line: number,
    fallbackText: string
  ): Promise<void> {
    const pos = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      await vscode.commands.executeCommand("editor.action.showHover");
    } catch {
      const lines = fallbackText.split(/\r?\n/);
      const head = lines[0]?.trim() ?? "";
      const label =
        head.length > 72 ? `${head.slice(0, 72)}…` : head.length > 0 ? head : "块批注";
      await vscode.window.showQuickPick([{ label, detail: fallbackText }], {
        title: "块批注",
        placeHolder: "Enter / Esc 关闭",
      });
    }
  }

  function applyDecorations(editor: vscode.TextEditor): void {
    if (editor.document.uri.scheme !== "file") {
      return;
    }
    const list = getAnnotationsForUri(editor.document.uri);
    const buckets: vscode.DecorationOptions[][] = PALETTE.map(() => []);

    for (const ann of list) {
      const ci = hashColorIndex(ann.id);
      const start = Math.max(0, ann.startLine);
      const end = Math.max(start, ann.endLine);
      const range = new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER);
      buckets[ci]!.push({ range });
    }

    decorationTypes.forEach((dt, i) => editor.setDecorations(dt, buckets[i]!));
  }

  /** 只刷新同一 URI 在分割编辑区等场景下的所有可见实例，避免每次删改扫一遍所有 Tab。 */
  function applyDecorationsForUriStr(uriStr: string): void {
    for (const ed of vscode.window.visibleTextEditors) {
      if (ed.document.uri.toString() === uriStr) {
        applyDecorations(ed);
      }
    }
  }

  function refreshAllEditors(): void {
    for (const ed of vscode.window.visibleTextEditors) {
      applyDecorations(ed);
    }
  }

  const codeLensProvider: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: codeLensEmitter.event,
    provideCodeLenses(document, _token) {
      if (document.uri.scheme !== "file") {
        return [];
      }
      const list = getAnnotationsForUri(document.uri);
      const hidden = getHiddenInlineIds();
      const lenses: vscode.CodeLens[] = [];
      for (const ann of list) {
        if (hidden.has(ann.id)) {
          continue;
        }
        const range = new vscode.Range(ann.startLine, 0, ann.startLine, 0);
        const preview = inlinePreviewTitle(ann.text);
        const editCmd: vscode.Command = {
          title: `📝 ${preview}`,
          command: "blockAnnotations.editAnnotation",
          arguments: [ann.id, document.uri.toString()],
          tooltip: "修改块批注",
        };
        const deleteCmd: vscode.Command = {
          title: "🗑️ 删除",
          command: "blockAnnotations.deleteAnnotation",
          arguments: [ann.id, document.uri.toString()],
          tooltip: "删除此块批注",
        };
        lenses.push(new vscode.CodeLens(range, editCmd));
        lenses.push(new vscode.CodeLens(range, deleteCmd));
      }
      return lenses;
    },
  };

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, codeLensProvider)
  );

  const hoverProvider: vscode.HoverProvider = {
    provideHover(document, position, _token) {
      if (document.uri.scheme !== "file") {
        return undefined;
      }
      const list = getAnnotationsForUri(document.uri);
      const line = position.line;
      const hit = list.find((a) => line >= a.startLine && line <= a.endLine);
      if (!hit) {
        return undefined;
      }
      const md = new vscode.MarkdownString();
      md.appendMarkdown("**块批注**\n\n");
      md.appendText(hit.text);
      if (getHiddenInlineIds().has(hit.id)) {
        const args = encodeURIComponent(JSON.stringify([hit.id]));
        md.appendMarkdown(
          `\n\n---\n*首行的 📝 / 🗑️ 已收起（例如执行过「Toggle Inline Preview」）。*` +
            `\n\n[点此恢复显示 📝 / 🗑️](command:blockAnnotations.showInlineById?${args})`
        );
      }
      md.isTrusted = true;
      const start = Math.max(0, hit.startLine);
      const end = Math.max(start, hit.endLine);
      const range = new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER);
      return new vscode.Hover(md, range);
    },
  };

  context.subscriptions.push(
    vscode.languages.registerHoverProvider({ scheme: "file" }, hoverProvider)
  );

  const sub = vscode.workspace.onDidChangeTextDocument((e) => {
    const doc = e.document;
    if (doc.uri.scheme === "file") {
      const uriKey = doc.uri.toString();
      let buffer = docTextCache.get(uriKey);
      if (buffer === undefined) {
        docTextCache.set(uriKey, doc.getText());
      } else {
        const list = getAnnotationsForUri(doc.uri);
        const removedIds: string[] = [];
        let annTouched = false;
        let cur: string = buffer;
        for (const change of e.contentChanges) {
          const ro = change.rangeOffset;
          const rl = change.rangeLength;
          const ins = change.text ?? "";
          const newBuf: string = cur.slice(0, ro) + ins + cur.slice(ro + rl);
          if (list.length > 0) {
            const kept: BlockAnnotation[] = [];
            for (const ann of list) {
              const [a0, a1] = lineBlockToHalfOpenOffsets(cur, ann.startLine, ann.endLine);
              const na0 = mapOffsetAfterEdit(a0, ro, rl, ins);
              const na1 = mapOffsetAfterEdit(a1, ro, rl, ins);
              const block = halfOpenOffsetsToLineBlock(newBuf, na0, na1);
              if (!block) {
                removedIds.push(ann.id);
                annTouched = true;
                continue;
              }
              if (block.startLine !== ann.startLine || block.endLine !== ann.endLine) {
                annTouched = true;
              }
              ann.startLine = block.startLine;
              ann.endLine = block.endLine;
              kept.push(ann);
            }
            if (kept.length !== list.length) {
              list.length = 0;
              list.push(...kept);
              annTouched = true;
            }
            list.sort((x, y) => x.startLine - y.startLine || x.endLine - y.endLine);
          }
          cur = newBuf;
        }
        if (cur !== doc.getText()) {
          cur = doc.getText();
        }
        docTextCache.set(uriKey, cur);
        if (annTouched) {
          setAnnotationsForUri(doc.uri, list.slice());
          void removeIdsFromHiddenInline(removedIds);
          schedulePersist();
          refreshCodeLenses();
        }
      }
    }
    const ed = vscode.window.visibleTextEditors.find((x) => x.document === doc);
    if (ed) {
      applyDecorations(ed);
    }
  });

  const sub2 = vscode.window.onDidChangeActiveTextEditor((ed) => {
    if (ed) {
      applyDecorations(ed);
    }
  });

  const subWs = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    refreshAllEditors();
    refreshCodeLenses();
  });

  const subRename = vscode.workspace.onDidRenameFiles(async (e) => {
    let changed = false;
    for (const { oldUri, newUri } of e.files) {
      if (oldUri.scheme !== "file" || newUri.scheme !== "file") {
        continue;
      }
      const oldRel = workspaceRelativePath(oldUri);
      const newRel = workspaceRelativePath(newUri);
      if (!oldRel || !newRel) {
        continue;
      }
      if (migrateStoredPathsAfterRename(oldRel, newRel)) {
        changed = true;
      }
    }
    if (changed) {
      await save();
      refreshAllEditors();
      refreshCodeLenses();
    }
    for (const { oldUri, newUri } of e.files) {
      if (oldUri.scheme === "file") {
        docTextCache.delete(oldUri.toString());
      }
      if (newUri.scheme === "file") {
        const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === newUri.toString());
        if (open) {
          docTextCache.set(open.uri.toString(), open.getText());
        }
      }
    }
  });

  void load().then(() => {
    for (const d of vscode.workspace.textDocuments) {
      if (d.uri.scheme === "file") {
        docTextCache.set(d.uri.toString(), d.getText());
      }
    }
    refreshAllEditors();
    refreshCodeLenses();
  });

  async function deleteAnnotationById(id: string, uriStr: string, confirm: boolean): Promise<void> {
    if (!id || !uriStr) {
      return;
    }
    const uri = vscode.Uri.parse(uriStr);
    if (workspaceRelativePath(uri) === undefined) {
      vscode.window.showWarningMessage(
        "块批注：当前文件不在已打开的工作区文件夹内，无法删除。"
      );
      return;
    }
    if (confirm) {
      const ok = await vscode.window.showWarningMessage(
        "确定删除这条块批注？",
        { modal: false },
        "删除",
        "取消"
      );
      if (ok !== "删除") {
        return;
      }
    }
    const prev = getAnnotationsForUri(uri);
    const list = prev.filter((a) => a.id !== id);
    if (list.length === prev.length) {
      return;
    }
    setAnnotationsForUri(uri, list);
    await removeIdsFromHiddenInline([id]);
    await save();
    applyDecorationsForUriStr(uriStr);
    refreshCodeLenses();
  }

  context.subscriptions.push(
    sub,
    sub2,
    subWs,
    subRename,
    ...decorationTypes,
    vscode.commands.registerCommand(
      "blockAnnotations.editAnnotation",
      async (...args: unknown[]) => {
        const { id, uriStr } = parseCodeLensArgs(args);
        if (!id || !uriStr) {
          vscode.window.showWarningMessage(
            "块批注：未能收到编辑参数。请执行 npm run compile 后重新用 F5 启动扩展。"
          );
          return;
        }
        const uri = vscode.Uri.parse(uriStr);
        if (workspaceRelativePath(uri) === undefined) {
          vscode.window.showWarningMessage(
            "块批注：当前文件不在已打开的工作区文件夹内，无法编辑。"
          );
          return;
        }
        const list = getAnnotationsForUri(uri);
        const hit = list.find((a) => a.id === id);
        if (!hit) {
          vscode.window.showWarningMessage("块批注：未找到该批注。");
          return;
        }
        const nextText = await editTextInWebviewPanel("修改块批注", hit.text);
        if (nextText === undefined) {
          return;
        }
        const trimmed = nextText.trim();
        if (!trimmed) {
          vscode.window.showWarningMessage("批注内容不能为空。");
          return;
        }
        hit.text = trimmed;
        setAnnotationsForUri(uri, list);
        await save();
        applyDecorationsForUriStr(uriStr);
        refreshCodeLenses();
      }
    ),
    vscode.commands.registerCommand(
      "blockAnnotations.deleteAnnotation",
      async (...args: unknown[]) => {
        const { id, uriStr } = parseCodeLensArgs(args);
        if (!id || !uriStr) {
          vscode.window.showWarningMessage(
            "块批注：未能收到删除参数。请执行 npm run compile 后重新用 F5 启动扩展。"
          );
          return;
        }
        await deleteAnnotationById(id, uriStr, true);
      }
    ),
    vscode.commands.registerCommand("blockAnnotations.showInlineById", async (...args: unknown[]) => {
      let id: string | undefined;
      if (args.length === 1 && Array.isArray(args[0])) {
        const a = args[0] as unknown[];
        id = typeof a[0] === "string" ? a[0] : undefined;
      } else {
        id = typeof args[0] === "string" ? args[0] : undefined;
      }
      if (!id) {
        return;
      }
      const hidden = getHiddenInlineIds();
      if (!hidden.has(id)) {
        return;
      }
      hidden.delete(id);
      await saveHiddenInlineIds(hidden);
      refreshCodeLenses();
    }),
    vscode.commands.registerCommand("blockAnnotations.toggleInlineAtCursor", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        return;
      }
      if (workspaceRelativePath(editor.document.uri) === undefined) {
        vscode.window.showWarningMessage("当前文件不在工作区文件夹内。");
        return;
      }
      const line = editor.selection.active.line;
      const list = getAnnotationsForUri(editor.document.uri);
      const hit = list.find((a) => line >= a.startLine && line <= a.endLine);
      if (!hit) {
        vscode.window.showInformationMessage("当前光标不在任何块批注范围内。");
        return;
      }
      const hidden = getHiddenInlineIds();
      if (hidden.has(hit.id)) {
        hidden.delete(hit.id);
      } else {
        hidden.add(hit.id);
      }
      await saveHiddenInlineIds(hidden);
      refreshCodeLenses();
    }),
    vscode.commands.registerCommand("blockAnnotations.add", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        vscode.window.showWarningMessage("需要已保存的本地文件。");
        return;
      }
      const rel = workspaceRelativePath(editor.document.uri);
      if (!rel) {
        vscode.window.showWarningMessage(
          "请用「文件 → 打开文件夹」打开项目根目录，且当前文件须在该文件夹内，批注才能显示与保存。"
        );
        return;
      }
      const sel = editor.selection;
      if (sel.isEmpty) {
        vscode.window.showInformationMessage("请先选中一段代码（多行范围），再添加块批注。");
        return;
      }
      const startLine = Math.min(sel.start.line, sel.end.line);
      const endLine = Math.max(sel.start.line, sel.end.line);
      const existing = getAnnotationsForUri(editor.document.uri);
      const overlaps = existing.some((a) =>
        rangesOverlap(a.startLine, a.endLine, startLine, endLine)
      );
      if (overlaps) {
        vscode.window.showWarningMessage(
          "选中范围与已有块批注重叠，无法添加新批注。请先删除或移动已有批注，或缩小选中范围。"
        );
        return;
      }
      const text = await vscode.window.showInputBox({
        title: "块批注",
        prompt: "输入批注内容（首行上方显示 📝；悬停色条可查看）",
        value: "",
      });
      if (text === undefined) {
        return;
      }
      const trimmed = text.trim();
      if (!trimmed) {
        vscode.window.showWarningMessage("批注内容不能为空。");
        return;
      }
      const ann: BlockAnnotation = {
        id: newAnnotationId(),
        file: rel,
        startLine,
        endLine,
        text: trimmed,
      };
      const merged = [...existing, ann].sort(
        (a, b) => a.startLine - b.startLine || a.endLine - b.endLine
      );
      setAnnotationsForUri(editor.document.uri, merged);
      await save();
      docTextCache.set(editor.document.uri.toString(), editor.document.getText());
      applyDecorationsForUriStr(editor.document.uri.toString());
      refreshCodeLenses();
      vscode.window.showInformationMessage("已添加块批注。");
    }),
    vscode.commands.registerCommand("blockAnnotations.removeAtCursor", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        return;
      }
      if (workspaceRelativePath(editor.document.uri) === undefined) {
        return;
      }
      const line = editor.selection.active.line;
      const list = getAnnotationsForUri(editor.document.uri);
      const hit = list.find((a) => line >= a.startLine && line <= a.endLine);
      if (!hit) {
        vscode.window.showInformationMessage("当前光标不在任何块批注范围内。");
        return;
      }
      const ok = await vscode.window.showWarningMessage(
        "确定删除光标所在的这条块批注？",
        { modal: false },
        "删除",
        "取消"
      );
      if (ok !== "删除") {
        return;
      }
      await deleteAnnotationById(hit.id, editor.document.uri.toString(), false);
    }),
    vscode.commands.registerCommand("blockAnnotations.showAtCursor", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        return;
      }
      const line = editor.selection.active.line;
      const list = getAnnotationsForUri(editor.document.uri);
      const hit = list.find((a) => line >= a.startLine && line <= a.endLine);
      if (!hit) {
        vscode.window.showInformationMessage("当前行没有块批注。");
        return;
      }
      await revealAndShowAnnotationHover(editor, line, hit.text);
    }),
    vscode.commands.registerCommand("blockAnnotations.listForFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        return;
      }
      const list = getAnnotationsForUri(editor.document.uri);
      if (list.length === 0) {
        vscode.window.showInformationMessage("当前文件没有块批注。");
        return;
      }
      const items = list.map((a) => ({
        label: `L${a.startLine + 1}–L${a.endLine + 1}`,
        description: a.text.length > 80 ? `${a.text.slice(0, 80)}…` : a.text,
        annotation: a,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: "选择批注以跳转",
      });
      if (!picked) {
        return;
      }
      const a = picked.annotation;
      const range = new vscode.Range(a.startLine, 0, a.endLine, 0);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      editor.selection = new vscode.Selection(a.startLine, 0, a.startLine, 0);
    }),
    vscode.commands.registerCommand("blockAnnotations.clearFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        return;
      }
      const rel = workspaceRelativePath(editor.document.uri);
      if (!rel) {
        return;
      }
      const ok = await vscode.window.showWarningMessage(
        `清除文件 ${path.basename(rel)} 的全部块批注？`,
        { modal: false },
        "清除",
        "取消"
      );
      if (ok !== "清除") {
        return;
      }
      const ids = getAnnotationsForUri(editor.document.uri).map((a) => a.id);
      setAnnotationsForUri(editor.document.uri, []);
      await removeIdsFromHiddenInline(ids);
      await save();
      applyDecorationsForUriStr(editor.document.uri.toString());
      refreshCodeLenses();
    })
  );
}

export function deactivate(): void {}
