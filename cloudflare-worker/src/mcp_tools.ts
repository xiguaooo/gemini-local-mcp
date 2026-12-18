export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface ScreenshotToolResponse {
  url: string;
  base64: string;
  mimeType: string;
  width: number;
  height: number;
  scaleFactor: number;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  // =========================================================================
  // Filesystem Tools
  // =========================================================================
  {
    name: "read_file",
    description:
      "Read the contents of a file on the local machine. Optionally specify a line range.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or workspace-relative path to the file.",
        },
        startLine: {
          type: "integer",
          description: "Optional 1-indexed start line.",
          minimum: 1,
        },
        endLine: {
          type: "integer",
          description: "Optional 1-indexed end line (inclusive).",
          minimum: 1,
        },
        encoding: {
          type: "string",
          description: "File encoding (default: utf-8).",
          default: "utf-8",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Write or overwrite a file on the local machine with the provided content.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or workspace-relative path to the file.",
        },
        content: {
          type: "string",
          description: "Full text content to write to the file.",
        },
        createDirectories: {
          type: "boolean",
          description:
            "Whether to create parent directories if they do not exist (default: true).",
          default: true,
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Apply targeted search-and-replace edits to an existing file on the local machine.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or workspace-relative path to the file.",
        },
        edits: {
          type: "array",
          description: "Ordered list of exact text replacements to apply.",
          items: {
            type: "object",
            properties: {
              oldText: {
                type: "string",
                description: "Exact existing text to replace.",
              },
              newText: {
                type: "string",
                description: "Replacement text.",
              },
            },
            required: ["oldText", "newText"],
          },
          minItems: 1,
        },
        dryRun: {
          type: "boolean",
          description:
            "If true, preview the diff without modifying the file on disk.",
          default: false,
        },
      },
      required: ["path", "edits"],
    },
  },
  {
    name: "list_directory",
    description:
      "List files and subdirectories inside a directory on the local machine.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or workspace-relative directory path.",
        },
        recursive: {
          type: "boolean",
          description: "Whether to list entries recursively (default: false).",
          default: false,
        },
        includeHidden: {
          type: "boolean",
          description:
            "Whether to include dotfiles and hidden entries (default: false).",
          default: false,
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description:
      "Search for files by glob pattern and/or grep-style text/regex content on the local machine.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Root directory path to search within.",
        },
        pattern: {
          type: "string",
          description: "Glob or filename pattern to match (e.g., '**/*.ts').",
        },
        contentPattern: {
          type: "string",
          description:
            "Optional text or regex pattern to search inside file contents.",
        },
        maxResults: {
          type: "integer",
          description: "Maximum number of matches to return (default: 100).",
          minimum: 1,
          default: 100,
        },
      },
      required: ["path", "pattern"],
    },
  },

  // =========================================================================
  // Terminal Tools
  // =========================================================================
  {
    name: "run_command",
    description:
      "Execute a shell command on the local machine. Potentially destructive commands may return a pending confirmationId requiring confirm_command.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory for command execution.",
        },
        timeoutMs: {
          type: "integer",
          description: "Optional execution timeout in milliseconds.",
          minimum: 100,
        },
      },
      required: ["command"],
    },
  },
  {
    name: "confirm_command",
    description:
      "Approve or reject a pending terminal command that required explicit confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        commandId: {
          type: "string",
          description: "Identifier of the pending command returned by run_command.",
        },
        approved: {
          type: "boolean",
          description: "True to execute the pending command, false to cancel it.",
        },
      },
      required: ["commandId", "approved"],
    },
  },

  // =========================================================================
  // Computer Use Tools
  // =========================================================================
  {
    name: "screenshot",
    description:
      "Capture a screenshot of the local machine's screen. Returns both an inline image block and a direct HTTPS URL with dimensions.",
    inputSchema: {
      type: "object",
      properties: {
        display: {
          type: "integer",
          description: "Optional display/monitor index (default: primary display).",
          minimum: 0,
        },
        format: {
          type: "string",
          enum: ["png", "webp"],
          description: "Image format for the screenshot (default: png).",
          default: "png",
        },
        quality: {
          type: "integer",
          description: "Optional compression quality (1-100) for WebP.",
          minimum: 1,
          maximum: 100,
        },
        region: {
          type: "object",
          description: "Optional capture region in logical screen coordinates.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
      },
    },
  },
  {
    name: "mouse_click",
    description: "Click the mouse at the specified screen coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        x: {
          type: "number",
          description: "Target X coordinate.",
        },
        y: {
          type: "number",
          description: "Target Y coordinate.",
        },
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          description: "Mouse button to click (default: left).",
          default: "left",
        },
        clicks: {
          type: "integer",
          description: "Number of clicks (e.g., 1 for single, 2 for double).",
          minimum: 1,
          default: 1,
        },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "mouse_move",
    description: "Move the mouse cursor to the specified screen coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        x: {
          type: "number",
          description: "Target X coordinate.",
        },
        y: {
          type: "number",
          description: "Target Y coordinate.",
        },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "mouse_drag",
    description:
      "Press and drag the mouse from start coordinates to end coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        startX: {
          type: "number",
          description: "Starting X coordinate.",
        },
        startY: {
          type: "number",
          description: "Starting Y coordinate.",
        },
        endX: {
          type: "number",
          description: "Ending X coordinate.",
        },
        endY: {
          type: "number",
          description: "Ending Y coordinate.",
        },
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          description: "Mouse button to hold during drag (default: left).",
          default: "left",
        },
        durationMs: {
          type: "integer",
          description: "Optional drag duration in milliseconds.",
          minimum: 0,
        },
      },
      required: ["startX", "startY", "endX", "endY"],
    },
  },
  {
    name: "mouse_scroll",
    description: "Scroll the mouse wheel at the specified screen coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        x: {
          type: "number",
          description: "Cursor X coordinate where scrolling occurs.",
        },
        y: {
          type: "number",
          description: "Cursor Y coordinate where scrolling occurs.",
        },
        deltaX: {
          type: "number",
          description: "Horizontal scroll amount (default: 0).",
          default: 0,
        },
        deltaY: {
          type: "number",
          description: "Vertical scroll amount (positive/negative per OS convention).",
        },
      },
      required: ["x", "y", "deltaY"],
    },
  },
  {
    name: "keyboard_type",
    description: "Type a string of text using the keyboard.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Text to type.",
        },
        intervalMs: {
          type: "integer",
          description: "Optional delay between keystrokes in milliseconds.",
          minimum: 0,
        },
      },
      required: ["text"],
    },
  },
  {
    name: "keyboard_hotkey",
    description:
      "Press a keyboard shortcut / key combination (e.g. ['cmd', 'c'] or ['ctrl', 'shift', 'p']).",
    inputSchema: {
      type: "object",
      properties: {
        keys: {
          type: "array",
          description: "List of keys to press together.",
          items: { type: "string" },
          minItems: 1,
        },
      },
      required: ["keys"],
    },
  },
  {
    name: "get_screen_info",
    description:
      "Get display dimensions, scale factor, and cursor position for the local machine.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function isScreenshotPayload(value: unknown): value is ScreenshotToolResponse {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.url === "string" &&
    typeof v.base64 === "string" &&
    typeof v.mimeType === "string" &&
    typeof v.width === "number" &&
    typeof v.height === "number"
  );
}

function isMcpToolCallResult(value: unknown): value is McpToolCallResult {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Array.isArray(v.content);
}

export function formatToolResult(
  toolName: string,
  result: unknown
): McpToolCallResult {
  if (toolName === "screenshot" && isScreenshotPayload(result)) {
    const scaleFactor =
      typeof result.scaleFactor === "number" ? result.scaleFactor : 1;
    return {
      content: [
        {
          type: "image",
          data: result.base64,
          mimeType: result.mimeType || "image/png",
        },
        {
          type: "text",
          text: `Screenshot captured (${result.width}x${result.height}, scaleFactor: ${scaleFactor}).\nURL: ${result.url}`,
        },
      ],
    };
  }

  if (isMcpToolCallResult(result)) {
    return result;
  }

  return {
    content: [
      {
        type: "text",
        text:
          typeof result === "string"
            ? result
            : JSON.stringify(result ?? null, null, 2),
      },
    ],
  };
}
