import type { FactoryCommands } from '../controller/service.ts';

// For tests whose routes run no commands.
const unused = (): never => {
  throw new Error('this test runs no commands');
};

export const unusedCommands: FactoryCommands = {
  cancel: unused,
  complete: unused,
  feedback: unused,
  pendingFeedback: unused,
  reply: unused,
  requestWorkValidation: unused,
  rerun: unused,
  retry: unused,
  retryRebased: unused,
  retryRebasedPreview: unused,
  returnToWork: unused,
  start: unused,
  stopRun: unused,
};
