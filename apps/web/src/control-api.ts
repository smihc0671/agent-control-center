import { ApiClient } from './api.js';

// One client/CSRF state shared by the extracted views, as in the original App module.
export const api = new ApiClient();
