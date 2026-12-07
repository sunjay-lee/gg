// 验证序号区分同一 SHA 的多次补验。长时间执行的模型审查不持有数据库锁。
export function verificationHistory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS fixer_verifications (
    seq INTEGER PRIMARY KEY, task TEXT NOT NULL, sha TEXT NOT NULL, goal TEXT NOT NULL,
    receipt TEXT, review TEXT);
    CREATE INDEX IF NOT EXISTS fixer_verification_task ON fixer_verifications(task,seq);`);
}

export function beginVerification(store, candidate, job, goal, prior) {
  const {db}=store;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row=db.prepare(`SELECT r.review FROM fixer_reviews r JOIN tasks t ON r.task=t.id
      WHERE r.task=? AND r.commit_oid=? AND r.job=? AND r.current=1 AND t.approval='pending'`)
      .get(candidate.id,candidate.commit,job);
    if (!row) throw Error('candidate_stale');
    const insert=db.prepare('INSERT INTO fixer_verifications(task,sha,goal,receipt,review) VALUES(?,?,?,?,?)');
    if (prior && row.review && !db.prepare('SELECT 1 FROM fixer_verifications WHERE task=?').get(candidate.id))
      insert.run(candidate.id,candidate.commit,prior.originalGoal??'',JSON.stringify(prior.verification??null),row.review);
    const seq=insert.run(candidate.id,candidate.commit,goal,null,null).lastInsertRowid;
    db.prepare("UPDATE fixer_reviews SET verdict='pending',review=NULL WHERE task=?").run(candidate.id);
    db.exec('COMMIT');
    return seq;
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

export function finishVerification(db,candidate,seq) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const review=JSON.stringify(candidate.review);
    db.prepare('UPDATE fixer_verifications SET receipt=?, review=? WHERE seq=?')
      .run(JSON.stringify(candidate.verification??null),review,seq);
    const result=db.prepare(`UPDATE fixer_reviews SET verdict=?, review=?
      WHERE task=? AND current=1 AND commit_oid=?
        AND (SELECT max(seq) FROM fixer_verifications WHERE task=?)=?
        AND EXISTS(SELECT 1 FROM tasks WHERE id=? AND approval='pending')`)
      .run(candidate.review.verdict,review,candidate.id,candidate.commit,candidate.id,seq,candidate.id);
    db.exec('COMMIT');
    return Boolean(result.changes);
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

export function excerpt(value,limit) {
  if (!value || value.length<=limit) return value;
  const half=Math.floor(limit/2);
  return value.slice(0,half)+'\n[… '+(value.length-2*half)+' characters omitted …]\n'+value.slice(-half);
}
