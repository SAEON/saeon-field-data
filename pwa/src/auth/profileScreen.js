import { createContext } from 'react';

// Which profile-menu screen is currently open ('users' | 'help' | null), so the profile menu shown on
// that screen does not offer to open the same screen again on top of itself.
export const ProfileScreenContext = createContext(null);
