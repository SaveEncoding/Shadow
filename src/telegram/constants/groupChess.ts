/** These are the only callbacks that may run on a shared group board. */
export const GROUP_DUEL_ACTION = /^cg:d:(\d{1,15}):(j|c|p|r|x|s:\d{1,2}|m:\d{1,2}-\d{1,2}|pr:\d{1,2}-\d{1,2}-[2345])$/;
export const GROUP_DUEL_START = 'cg:duel';
export const GROUP_DUEL_RESUME = 'cg:duel:resume';
