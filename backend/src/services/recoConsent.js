async function lockRecoAccount(tx, userId) {
  const [account] = await tx.$queryRaw`
    SELECT "personalizedRecs", "recsResetAt" FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE
  `;
  return account;
}

function mayRecord(account, startedAt) {
  return Boolean(account?.personalizedRecs && (!account.recsResetAt || startedAt > account.recsResetAt));
}

module.exports = { lockRecoAccount, mayRecord };
