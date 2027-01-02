// src/provider.ts has its own copy of the AI SDK's types, so that `ai` isn't a dependency. This compiles only while its
// model is one that the AI SDK takes.
import { streamText, type LanguageModel } from "ai"
import type { AgentLanguageModel } from "../../src/provider.js"

declare const model: AgentLanguageModel
export const asLanguageModel: LanguageModel = model
export const call = () => streamText({ model, prompt: "Hello" })
