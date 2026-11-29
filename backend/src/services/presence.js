async function visiblePresenceContacts(db, userId) {
  const memberships = await db.conversationParticipant.findMany({
    where: { userId },
    select: { conversation: { select: { participants: {
      where: { userId: { not: userId } },
      select: { userId: true, user: { select: { profile: { select: { visibility: true } } } } }
    } } } }
  });
  const contacts = new Map(memberships.flatMap(({ conversation }) => conversation.participants.map((row) => [row.userId, row])));
  if (!contacts.size) return [];
  const ids = [...contacts.keys()];
  const [blocks, follows, account] = await Promise.all([
    db.block.findMany({ where: { OR: [{ blockerId: userId, blockedId: { in: ids } }, { blockedId: userId, blockerId: { in: ids } }] }, select: { blockerId: true, blockedId: true } }),
    db.follow.findMany({ where: { accepted: true, OR: [{ followerId: userId, followedId: { in: ids } }, { followedId: userId, followerId: { in: ids } }] }, select: { followerId: true, followedId: true } }),
    db.user.findUnique({ where: { id: userId }, select: { profile: { select: { visibility: true } } } })
  ]);
  if (!account) return [];
  const blocked = new Set(blocks.flatMap((row) => [row.blockerId, row.blockedId]));
  const followsSubject = new Set(follows.filter((row) => row.followedId === userId).map((row) => row.followerId));
  const subjectFollows = new Set(follows.filter((row) => row.followerId === userId).map((row) => row.followedId));
  return ids.filter((id) => !blocked.has(id)
    && (account.profile?.visibility !== 'PRIVATE' || followsSubject.has(id))
    && (contacts.get(id).user.profile?.visibility !== 'PRIVATE' || subjectFollows.has(id)));
}

module.exports = { visiblePresenceContacts };
