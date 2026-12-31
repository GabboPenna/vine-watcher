"use strict";

const { sleep } = require("./utils");

// One outbound product operation at a time, with new notifications ahead of
// cosmetic edits. Re-read persisted notification state immediately before send.
class ProductSender {
  constructor({ telegram, storage, intervalMs = 1000, logger = console, onDelivery }) {
    Object.assign(this, { telegram, storage, intervalMs, logger, onDelivery });
    this.queue = [];
    this.pending = null;
    this.closed = false;
    this.remaining = 0;
    this.lastSentAt = 0;
    this.background = false;
    this.stats = { sent: 0, failed: 0, discarded: 0 };
  }

  beginCycle(limit) { this.remaining = Math.max(0, Number(limit) || 0); }

  status() {
    const { pending, oldest } = this.storage.db.prepare(
      "SELECT count(*) AS pending, min(queued_at) AS oldest FROM telegram_outbox"
    ).get();
    return { ...this.stats, pending, oldestSeconds: oldest ? Math.floor((Date.now() - oldest) / 1000) : 0 };
  }

  enqueue(kind, args) {
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      this.queue.push({ kind, args, resolve, reject });
      this.start();
    });
  }

  sendProduct(product, scoring) { return this.enqueue("send", [product, scoring]); }
  editProductNotification(handle, product, scoring) { return this.enqueue("edit", [handle, product, scoring]); }

  // Only enable recovery after the first successful live inventory, never in dry-run.
  kick() {
    if (this.closed || this.telegram.enabled === false) return;
    if (!this.background) this.blockedUntil = Number(this.storage.getSetting("telegram_outbox_resume_ms", 0));
    this.background = true;
    return this.start();
  }

  start() {
    if (this.pending) {
      this.wake = true;
      return this.pending;
    }
    this.wake = false;
    this.pending = this.drain().catch(error => {
      this.logger.error(`Telegram queue worker failed: ${error.message}`);
      for (const job of this.queue.splice(0)) job.reject(error);
    }).finally(() => {
      this.pending = null;
      if ((this.wake || this.queue.length) && !this.closed) this.start();
    });
    return this.pending;
  }

  async deliver(job) {
    const product = this.storage.productById(job.product_id);
    if (!product?.present_now || product.notified) {
      this.storage.deleteNotification.run(job.product_id);
      this.stats.discarded++;
      return;
    }
    this.remaining--;
    this.lastSentAt = Date.now();
    product.value_lookup_pending = Boolean(job.value_pending && !Number(product.estimated_value_eur));
    let sent;
    try {
      sent = await this.telegram.sendProduct(product, JSON.parse(job.scoring_json));
      if (!sent) throw new Error("Telegram did not confirm delivery");
    } catch (error) {
      const delay = Math.max(error.retryAfterMs || 0, Math.min(300000, 5000 * 2 ** Math.min(job.attempts, 6)));
      if (error.status === 429) {
        this.blockedUntil = Date.now() + delay;
        this.storage.setSetting("telegram_outbox_resume_ms", this.blockedUntil);
      }
      this.storage.deferNotification(job, Date.now() + delay);
      this.stats.failed++;
      this.onDelivery?.(job.cycle_id, false);
      this.logger.warn(`Telegram retry in ${delay}ms for product id=${product.id}: ${error.message}`);
      return;
    }
    this.storage.ackNotification(job, sent, product.estimated_value_eur);
    this.stats.sent++;
    this.onDelivery?.(job.cycle_id, true);
    this.logger.info(`Telegram notification sent for product id=${product.id} queue_ms=${Date.now() - job.queued_at}`);
  }

  async drain() {
    while (!this.closed) {
      if (this.background && this.blockedUntil > Date.now()) {
        for (const job of this.queue.splice(0)) job.reject(new Error("Telegram retry cooldown active"));
        break;
      }
      if (!this.queue.length && !(this.background && this.remaining > 0 &&
          this.storage.readyNotification.get(Date.now()))) break;
      const wait = Math.max(0, this.lastSentAt + this.intervalMs - Date.now());
      if (wait) await sleep(wait);
      if (this.closed) break;
      if (this.background && this.remaining > 0) {
        const due = this.storage.readyNotification.get(Date.now());
        if (due) {
          await this.deliver(due);
          continue;
        }
      }
      if (!this.queue.length) break;
      const firstSend = this.queue.findIndex((job) => job.kind === "send");
      const job = this.queue.splice(firstSend < 0 ? 0 : firstSend, 1)[0];
      try {
        if (job.kind === "send") {
          const [product, scoring] = job.args;
          const fresh = this.storage.productById(product.id);
          if (!fresh || fresh.notified || !fresh.present_now || this.remaining <= 0) {
            job.resolve(false);
            continue;
          }
          this.remaining -= 1;
          this.lastSentAt = Date.now();
          const notification = { ...product, ...fresh };
          const sent = await this.telegram.sendProduct(notification, scoring);
          if (sent) {
            const saved = this.storage.markNotified(fresh.id, sent);
            // A value lookup can finish while Telegram is accepting this message.
            if (Number(saved.estimated_value_eur) > 0 &&
                Number(saved.estimated_value_eur) !== Number(notification.estimated_value_eur)) {
              this.storage.updateProductValue(saved.id, saved.estimated_value_eur);
            }
          }
          job.resolve(sent);
        } else {
          this.lastSentAt = Date.now();
          job.resolve(await this.telegram.editProductNotification(...job.args));
        }
      } catch (error) { job.reject(error); }
    }
  }

  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.resolve(false);
    if (this.pending) await this.pending;
  }
}

module.exports = { ProductSender };
