import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  addPet: vi.fn(async () => {}),
  replacePetSprite: vi.fn(async () => {}),
  updatePetMeta: vi.fn(async () => {}),
}))

vi.mock("@/lib/pet/api", () => ({
  ...api,
  slugifyPetId: (s: string) => s,
}))

import enMessages from "@/i18n/messages/en.json"
import type { PetSummary } from "@/lib/pet/types"
import { PetEditor } from "./pet-editor"

const PET: PetSummary = {
  id: "mochi",
  displayName: "Mochi",
  description: "Old text",
  spritesheetPath: "/pets/mochi.webp",
}

const form = enMessages.Pet.manager.form

function saveWithDescription(text: string) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PetEditor open target={PET} onClose={() => {}} onSaved={() => {}} />
    </NextIntlClientProvider>
  )
  fireEvent.change(screen.getByLabelText(form.description), {
    target: { value: text },
  })
  fireEvent.click(screen.getByRole("button", { name: form.saveUpdate }))
}

// ACanvasHERE/dodoer#2205：后端把 null 读成「不改」，清空简介要发空字符串。
describe("PetEditor description on edit", () => {
  beforeEach(() => {
    api.updatePetMeta.mockClear()
  })

  it.each(["", "   "])(
    "sends an empty string when cleared to %j",
    async (text) => {
      saveWithDescription(text)
      await waitFor(() => expect(api.updatePetMeta).toHaveBeenCalledTimes(1))
      expect(api.updatePetMeta).toHaveBeenCalledWith("mochi", {
        displayName: "Mochi",
        description: "",
      })
    }
  )

  it("sends the trimmed text", async () => {
    saveWithDescription("  New text  ")
    await waitFor(() => expect(api.updatePetMeta).toHaveBeenCalledTimes(1))
    expect(api.updatePetMeta).toHaveBeenCalledWith("mochi", {
      displayName: "Mochi",
      description: "New text",
    })
  })
})
