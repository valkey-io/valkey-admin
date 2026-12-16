import { useCallback, useMemo } from "react"
import CodeMirror, { type ReactCodeMirrorProps, type ViewUpdate } from "@uiw/react-codemirror"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { detectSeparator } from "./code-editor-utils"
import { cn } from "@/lib/utils"

const appTheme = EditorView.theme({
  "&": { backgroundColor: "transparent", color: "var(--foreground)" },
  ".cm-content": { padding: "0.5rem 0.75rem", caretColor: "var(--foreground)", fontFamily: "inherit" },
  ".cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
})

function CodeEditor({ value = "", onChange, extensions = [], basicSetup, className, ...props }: ReactCodeMirrorProps) {
  // Detect separator once on mount from the initial value.
  // The component is conditionally rendered, so this is always the original stored value.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sep = useMemo(() => detectSeparator(value as string), [])

  const allExtensions = useMemo(
    () => [appTheme, ...(sep ? [EditorState.lineSeparator.of(sep)] : []), ...extensions],
    // sep is stable (computed once); extensions identity is the caller's responsibility
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sep],
  )

  // Read back via sliceString so the separator set above is used in the output.
  const handleChange = useCallback((_: string, viewUpdate: ViewUpdate) => {
    if (onChange) {
      const { doc, lineBreak } = viewUpdate.state
      onChange(doc.sliceString(0, doc.length, lineBreak), viewUpdate)
    }
  }, [onChange])

  return (
    <CodeMirror
      basicSetup={{
        lineNumbers: false,
        foldGutter: false,
        highlightActiveLine: false,
        syntaxHighlighting: false,
        ...basicSetup as object,
      }}
      className={cn(
        "min-h-[100px] w-full rounded-md border border-input bg-transparent",
        "dark:bg-input/30 text-sm shadow-xs resize-y overflow-auto",
        "focus-within:ring-[3px] focus-within:ring-ring/50 focus-within:border-ring",
        className,
      )}
      extensions={allExtensions}
      onChange={handleChange}
      theme="none"
      value={value}
      {...props}
    />
  )
}

export { CodeEditor }
