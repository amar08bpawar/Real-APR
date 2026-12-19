/**
 * Shared server-only Gemini client, model-aware latency tuning,
 * and bounded in-memory SHA-256 cache for uploaded documents.
 */

import crypto from 'node:crypto';
import { GoogleGenAI, MediaResolution, ThinkingLevel } from '@google/genai';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

let cachedClient = null;
let cachedApiKey = null;

/**
 * Reuses a single GoogleGenAI client instance per API key to preserve
 * HTTP keep-alive connections and avoid per-request initialization overhead.
 */
export function getGeminiClient(apiKey) {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) return null;
  if (cachedClient && cachedApiKey === trimmed) {
    return cachedClient;
  }
  cachedClient = new GoogleGenAI({ apiKey: trimmed });
  cachedApiKey = trimmed;
  return cachedClient;
}

/**
 * Returns model-appropriate low-latency thinking configuration.
 * - Gemini 3.x models accept thinkingLevel: MINIMAL.
 * - Gemini 2.5 models accept thinkingBudget: 0.
 * - Other models omit thinkingConfig for safe forward compatibility.
 */
export function buildFastThinkingConfig(model) {
  if (/^gemini-3/i.test(model)) {
    return { thinkingLevel: ThinkingLevel.MINIMAL };
  }
  if (/^gemini-2\.5/i.test(model)) {
    return { thinkingBudget: 0 };
  }
  return undefined;
}

export function buildFastMediaConfig(model) {
  const config = {
    mediaResolution: MediaResolution.MEDIA_RESOLUTION_MEDIUM,
  };
  const thinkingConfig = buildFastThinkingConfig(model);
  if (thinkingConfig) {
    config.thinkingConfig = thinkingConfig;
  }
  return config;
}

/**
 * Lightweight bounded in-memory LRU cache keyed by SHA-256 of uploaded bytes + namespace.
 * Prevents redundant Gemini round-trips when users retry or re-upload the same file.
 */
const MAX_CACHE_ENTRIES = 40;
const CACHE_TTL_MS = 15 * 60 * 1000;
const docCache = new Map();

export function hashDocumentKey(namespace, model, mimeType, buffer) {
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  return `${namespace}:${model}:${mimeType}:${hash}`;
}

export function getCachedDocResult(key) {
  const entry = docCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    docCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  docCache.delete(key);
  docCache.set(key, entry);
  return entry.value;
}

export function setCachedDocResult(key, value) {
  if (docCache.has(key)) {
    docCache.delete(key);
  }
  while (docCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = docCache.keys().next().value;
    if (!oldestKey) break;
    docCache.delete(oldestKey);
  }
  docCache.set(key, { createdAt: Date.now(), value });
}

export function clearDocCache() {
  docCache.clear();
}
