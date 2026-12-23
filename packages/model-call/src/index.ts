// D#291 PI-2a: the server-side model-call seam (bring-your-own-key only).
export type { ModelCallCtx, CompleteJsonParams, CompleteJsonResult } from './completeJson.js';
export { completeJson } from './completeJson.js';
export { streamTurn } from './streamTurn.js';
export type { StreamTurnParams, StreamTurnResult, ToolCall, RejectedToolCall, ToolCallRejectReason } from './streamTurn.js';
export type { StreamMessage, StreamToolDef, StreamContent } from './hosts.js';
export { ModelCallError } from './keyUse.js';
export type { ModelCallErrorCode } from './keyUse.js';
export { MODEL_HOSTS, defaultModelFor, pricedModelOf } from './hosts.js';
export { TOOL_PREAMBLE_OVERHEAD_TOKENS } from './streamGateway.js';
export { visionTurn, visionRequestBody, assertDisallowsTraining, visionWorstCaseUsage, VISION_MODEL, NO_TRAINING_PROVIDER_OPTIONS, VISION_IMAGE_TOKENS } from './visionTurn.js';
export { artifactTurn, artifactRequestBody, ARTIFACT_MODEL } from './artifactTurn.js';
export type { ArtifactTurnParams, ArtifactTurnResult } from './artifactTurn.js';
export type { VisionTurnParams, VisionTurnResult, VisionMessage, VisionPart, VisionToolCall } from './visionTurn.js';
export { wallpaperTurn, wallpaperRequestBody, assertZeroDataRetention, isNoZdrAnswer, zdrConfirmedBy, gatewayMetaOf, servedProviderOf, WALLPAPER_IMAGE_MODEL, WALLPAPER_PROVIDER, WALLPAPER_PROVIDER_OPTIONS, WALLPAPER_MAX_TOKENS, WALLPAPER_SYSTEM_PROMPT, WALLPAPER_TIMEOUT_MS, WRONG_PROVIDER, ZDR_NOT_CONFIRMED, NO_ZDR_ERROR_TYPE } from './wallpaperTurn.js';
export type { WallpaperTurnParams, WallpaperTurnResult } from './wallpaperTurn.js';
export { validateWallpaperDataUrl, WALLPAPER_MAX_BYTES, WALLPAPER_MIN_SIDE, WALLPAPER_MAX_SIDE, WALLPAPER_MAX_BASE64_CHARS } from './wallpaperImage.js';
export type { WallpaperImage, WallpaperImageRefusal, WallpaperImageResult } from './wallpaperImage.js';
export {
  wallpaperPromptTurn, wallpaperPromptRequestBody, wallpaperPromptUserMessage, wallpaperNonce, WALLPAPER_NONCE_LENGTH, WALLPAPER_PROMPT_TEMPERATURE, WALLPAPER_PROMPT_MODEL, WALLPAPER_PROMPT_PROVIDER, WALLPAPER_PROMPT_PROVIDER_OPTIONS,
  WALLPAPER_PROMPT_MAX_TOKENS, WALLPAPER_PROMPT_TIMEOUT_MS, WALLPAPER_PROMPT_SYSTEM_PROMPT, WALLPAPER_PROMPT_SCHEMA,
  WALLPAPER_IDEA_COUNT, WALLPAPER_EXISTING_MAX, WALLPAPER_EXISTING_CHARS, wallpaperPromptMaxUserBytes,
} from './wallpaperPromptTurn.js';
export type { WallpaperPromptTurnParams, WallpaperPromptTurnResult } from './wallpaperPromptTurn.js';
