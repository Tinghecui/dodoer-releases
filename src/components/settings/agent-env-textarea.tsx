"use client"

import { useState } from "react"

import { Textarea } from "@/components/ui/textarea"

/** `KEY=value` lines, the ones named in `managed` apart from the rest. */
function split(
  text: string,
  managed: readonly string[]
): { own: string[]; managed: string[] } {
  const parts = { own: [] as string[], managed: [] as string[] }
  for (const line of text === "" ? [] : text.split("\n")) {
    const name = line.split("=", 1)[0].trim()
    const theirs = line.includes("=") && managed.includes(name)
    parts[theirs ? "managed" : "own"].push(line)
  }
  return parts
}

/** An agent's variables as text. What CoTeam manages is not in it: the server
 *  keeps those whatever is sent, so typing there changed nothing. The text the
 *  page holds still has them. */
export function AgentEnvTextarea({
  value,
  managed,
  onChange,
  ...props
}: {
  value: string
  managed: readonly string[]
  onChange: (value: string) => void
} & Omit<React.ComponentProps<typeof Textarea>, "value" | "onChange">) {
  // As typed until the field is left: a line must not vanish at its `=`.
  const [typed, setTyped] = useState<string | null>(null)
  return (
    <Textarea
      {...props}
      value={typed ?? split(value, managed).own.join("\n")}
      onChange={(event) => {
        const text = event.target.value
        setTyped(text)
        onChange(
          [...split(value, managed).managed, ...split(text, managed).own].join(
            "\n"
          )
        )
      }}
      onBlur={() => setTyped(null)}
    />
  )
}
