import { useMemo } from "react"
import CodeMirror, { type ReactCodeMirrorProps } from "@uiw/react-codemirror"
import { EditorView } from "@codemirror/view"
import { cn } from "@/lib/utils"

const appTheme = EditorView.theme({
  "&": { backgroundColor: "transparent", color: "var(--foreground)" },
  ".cm-content": { padding: "0.5rem 0.75rem", caretColor: "var(--foreground)", fontFamily: "inherit" },
  ".cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
})

function CodeEditor({ value = "", extensions = [], basicSetup, className, "aria-label": ariaLabel, ...props }: ReactCodeMirrorProps) {
  // Normalize to LF so CodeMirror's internal doc.toString() always matches the value prop.
  // Callers receive LF from onChange; apply detectSeparator + replace at save time if needed.
  const lfValue = useMemo(() => (value as string).replace(/\r\n|\r/g, "\n"), [value])

  const allExtensions = useMemo(() => [
    appTheme,
    ...(ariaLabel ? [EditorView.contentAttributes.of({ "aria-label": ariaLabel as string })] : []),
    ...extensions,
  ], [ariaLabel, extensions])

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
      theme="none"
      value={lfValue}
      {...props}
    />
  )
}

export { CodeEditor }
