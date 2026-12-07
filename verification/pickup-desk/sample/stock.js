function pickupDecision({ requested, onHand, reserved, frozen }) {
  const available = onHand - reserved;
  if (frozen) return { ready: false, reason: '该批次已冻结' };
  if (requested >= available) return { ready: false, reason: '库存不足' };
  return { ready: true, reason: '可以备货' };
}
