/**
 * 读失败的文件标签（#1703）：编辑区不挂代码编辑器、不带行号，改成一块提示。
 * 文件被外部删掉或挪走时只说「已删除或移走」，别的读失败说「无法加载内容」
 * 加原因。编辑器和各类预览都 mock 掉，这里只看面板选哪条分支。
 */
import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { FileWorkspacePanel } from "./file-workspace-panel"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"
import { buildFileTabId } from "@/lib/file-tab-id"

const ABS_PATH = "/repo/qa-del.txt"
const TAB_ID = buildFileTabId({ kind: "file", path: ABS_PATH })

const { state, stableT } = vi.hoisted(() => ({
  state: {
    activeFileTab: null as unknown,
  },
  // 带命名空间的假翻译：断言能看出用的是哪一条文案、带了什么参数
  stableT: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    values?.message !== undefined
      ? `${ns}.${key}|${String(values.message)}`
      : `${ns}.${key}`,
}))

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => stableT(ns),
}))
vi.mock("next/dynamic", () => ({
  default: () =>
    function MonacoStub() {
      return <div data-testid="monaco-editor" />
    },
}))
vi.mock("@/lib/monaco-local", () => ({}))
vi.mock("@/lib/monaco-themes", () => ({
  defineMonacoThemes: () => {},
  MONACO_UNICODE_HIGHLIGHT_OPTIONS: {},
  useMonacoWorkspaceTheme: () => "vs",
}))
vi.mock("@/contexts/monaco-model-context", () => ({
  useTrackMonacoModel: () => () => {},
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useEditorFont: () => ({
    editorFontStack: "monospace",
    editorFontSize: 13,
    editorLigatures: false,
    editorWordWrap: false,
    setEditorWordWrap: () => {},
  }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (select: (s: unknown) => unknown) =>
    select({ tabs: [], activeTabId: null }),
}))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (select: (s: unknown) => unknown) =>
    select({ allFolders: [{ id: 1, path: "/repo", rootPath: "/repo" }] }),
}))
// 各类预览不在这里测；它们会顺带引进整套标签存储，mock 掉
vi.mock("@/components/files/markdown-document-preview", () => ({
  MarkdownDocumentPreview: () => null,
}))
vi.mock("@/components/files/html-preview", () => ({ HtmlPreview: () => null }))
vi.mock("@/components/files/image-preview", () => ({
  ImagePreview: () => null,
}))
vi.mock("@/components/files/pdf-preview", () => ({ PdfPreview: () => null }))
vi.mock("@/components/browser/browser-tab-view", () => ({
  BrowserTabView: () => null,
}))
vi.mock("@/components/files/kept-office-previews", () => ({
  KeptOfficePreviews: () => null,
  isOfficeFileTab: () => false,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceFileTabs: () => ({
    activeFileTab: state.activeFileTab,
    pendingFileReveal: null,
    previewFileTabIds: new Set<string>(),
  }),
  useWorkspaceActions: () => ({
    consumePendingFileReveal: vi.fn(),
    openBranchDiff: vi.fn(),
    openCommitDiff: vi.fn(),
    openFilePreview: vi.fn(),
    openWorkingTreeDiff: vi.fn(),
    saveActiveFile: vi.fn(),
    setFileTabComposing: vi.fn(),
    updateFileTabContent: vi.fn(),
  }),
}))

function fileTab(overrides: Partial<FileWorkspaceTab> = {}): FileWorkspaceTab {
  return {
    id: TAB_ID,
    kind: "file",
    title: "qa-del.txt",
    path: ABS_PATH,
    language: "plaintext",
    content: "",
    loading: false,
    ...overrides,
  } as FileWorkspaceTab
}

describe("FileWorkspacePanel load-failed file tab (#1703)", () => {
  beforeEach(() => {
    state.activeFileTab = null
  })

  it("an externally deleted file shows only the deleted notice, no editor", () => {
    state.activeFileTab = fileTab({
      content: "Folder.workspaceContext.unableLoadContent|deleted",
      saveState: "error",
      saveError: "Folder.workspaceContext.fileNoLongerExists",
      loadFailed: true,
      loadNotFound: true,
    } as Partial<FileWorkspaceTab>)

    render(<FileWorkspacePanel />)

    expect(
      screen.getByText("Folder.workspaceContext.fileNoLongerExists")
    ).toBeInTheDocument()
    expect(screen.queryByText(/unableLoadContent/)).toBeNull()
    expect(screen.queryByTestId("monaco-editor")).toBeNull()
  })

  it("any other read failure says it could not load, with the reason, no editor", () => {
    state.activeFileTab = fileTab({
      content: "Folder.workspaceContext.unableLoadContent|server down",
      saveState: "error",
      saveError: "server down",
      loadFailed: true,
      loadNotFound: false,
    } as Partial<FileWorkspaceTab>)

    render(<FileWorkspacePanel />)

    expect(
      screen.getByText("Folder.workspaceContext.unableLoadContent|server down")
    ).toBeInTheDocument()
    expect(screen.queryByText(/fileNoLongerExists/)).toBeNull()
    expect(screen.queryByTestId("monaco-editor")).toBeNull()
  })

  it("a normally loaded file still mounts the editor", () => {
    state.activeFileTab = fileTab({ content: "hello" })

    render(<FileWorkspacePanel />)

    expect(screen.getByTestId("monaco-editor")).toBeInTheDocument()
  })
})
