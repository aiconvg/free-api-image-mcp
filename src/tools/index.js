import { processImageTool, removeBackgroundTool, makeIdPhotoTool, getQuotaTool } from './image.js';

export { processImageTool, removeBackgroundTool, makeIdPhotoTool, getQuotaTool };
export const TOOLS = [processImageTool, removeBackgroundTool, makeIdPhotoTool, getQuotaTool];
export const TOOL_COUNT = TOOLS.length;
