export function commandTokens(command: string): string[];
export function dependencyCommand(command: string): boolean;
export function pytestCommand(command: string): boolean;

export function nodeTestPaths(parts: string[]): string[];
export function pythonUnittestCommand(command: string): boolean;
export function nodeTestCommand(command: string): boolean;
export function verificationTestCommand(command: string): boolean;
