/**
 * The synthetic people every browser test signs in as. Kept apart from the sign-in helpers so any
 * helper can use them without loading the licence helpers (and the test signing key they read).
 */
export const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' } as const;
export const CASHIER = { name: 'Cara Cashier', pin: '4321' } as const;
export const PHARMACIST = { name: 'Pam Pharmacist', pin: '246813' } as const;
export const STOCK_CLERK = { name: 'Sam Stock', pin: '1357' } as const;
export const DISPENSER = { name: 'Dina Dispenser', pin: '8642' } as const;
