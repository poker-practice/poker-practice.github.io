// Messages between the lab page and its worker.
export type LabCommand = 'solve' | 'write' | 'verify' | 'delete';
export type LabRequest = { cmd: LabCommand };
export type LabReply = { log: string } | { done: LabCommand };
