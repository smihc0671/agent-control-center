export {
  DataDirectoryError,
  initializeDataDirectories,
  type DataDirectories,
} from './data-directories.js';
export {
  authorizeExistingPath,
  PathContainmentError,
  revalidatePath,
  type AuthorizedPath,
  type PathIdentity,
} from './path-containment.js';
export { type HostResourceSample, WindowsResourceSampler } from './resource-sampler.js';
export {
  type WindowsAlternateIdentity,
  type OwnedProcessResourceSample,
  type ProtectedControllerTarget,
  WindowsJobProcess,
  type WindowsProcessLaunch,
} from './job-object-process.js';
export {
  inspectPersistedProcess,
  type PersistedProcessInspection,
} from './win32-process-native.js';
export {
  controllerProcessDenyMask,
  controllerProcessPolicyVersion,
  censusWorkerProcesses,
  ControllerProcessProtection,
  type WorkerProcessCensusResult,
} from './process-security.js';
