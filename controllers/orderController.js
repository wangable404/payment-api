const uuid = require("uuid");
const ApiError = require("../error/ApiError");
const { Op } = require("sequelize");
const { Order } = require("../models/model");
const yookassaService = require("../services/yookassa.service");

const MIN_AMOUNT = 50.0;

class OrderController {
  async createOrder(req, res, next) {
    try {
      const { email, phone, price, fio } = req.body;

      const errors = [];
      const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      const amountFloat = parseFloat(price);

      if (!emailValid) {
        errors.push("Введите корректный e-mail для чека.");
      }
      if (!fio || fio.trim() === "") {
        errors.push("Введите ФИО плательщика.");
      }
      if (!phone || phone.trim() === "") {
        errors.push("Введите номер телефона для связи.");
      }
      if (Number.isNaN(amountFloat) || amountFloat <= 0) {
        errors.push("Сумма должна быть больше 0.");
      } else if (amountFloat < MIN_AMOUNT) {
        errors.push(`Минимальная сумма оплаты — ${MIN_AMOUNT} ₽.`);
      }

      if (errors.length > 0) {
        return next(ApiError.badRequest(errors.join(", ")));
      }

      const orderId = uuid.v4().replace(/-/g, "");

      const paymentData = await yookassaService.createPayment(
        amountFloat,
        `Заказ №${orderId} (${fio})`,
        {
          orderId,
          customer_fio: fio,
          customer_phone: phone,
          customer_email: email,
        },
        {
          email,
          fio,
          description:
            "Передача неисключительного права использования программы для ЭВМ (облачной телематической системы)",
          vatCode: "1",
        },
      );

      if (!paymentData || !paymentData.confirmation?.confirmation_url) {
        throw new Error("Не удалось создать платеж");
      }

      const order = await Order.create({
        id: orderId,
        email,
        phone,
        price: amountFloat.toString(),
        paid: false,
        fio,
        paymentId: paymentData.id,
        paymentStatus: paymentData.status,
        paymentUrl: paymentData.confirmation.confirmation_url,
        yookassaMetadata: paymentData.metadata,
      });

      return res.json({
        success: true,
        order: {
          id: order.id,
          email: order.email,
          phone: order.phone,
          price: order.price,
          fio: order.fio,
          paid: order.paid,
        },
        paymentUrl: paymentData.confirmation.confirmation_url,
        paymentId: paymentData.id,
      });
    } catch (err) {
      return next(
        ApiError.badRequest(err.message || "Ошибка создания платежа"),
      );
    }
  }

  async getAllOrders(req, res, next) {
    try {
      const user = req.user;

      if (user.role !== "ADMIN") {
        return next(ApiError.forbidden("Нет доступа"));
      }

      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 15;
      const offset = (page - 1) * limit;

      const filter = req.query.filter || "all";
      const search = req.query.search || "";

      const whereClause = {};

      if (filter === "paid") {
        whereClause.paid = true;
      } else if (filter === "pending") {
        whereClause.paid = false;
      }

      if (search) {
        whereClause[Op.or] = [
          { fio: { [Op.like]: `%${search}%` } },
          { email: { [Op.like]: `%${search}%` } },
          { phone: { [Op.like]: `%${search}%` } },
        ];
      }

      const { count, rows } = await Order.findAndCountAll({
        where: whereClause,
        order: [["createdAt", "DESC"]],
        limit,
        offset,
        attributes: { exclude: ["updatedAt"] },
      });

      return res.json({
        success: true,
        data: rows,
        pagination: {
          currentPage: page,
          totalPages: Math.ceil(count / limit),
          totalItems: count,
          itemsPerPage: limit,
        },
      });
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async getOrderStats(req, res, next) {
    try {
      const user = req.user;

      if (user.role !== "ADMIN") {
        return next(ApiError.forbidden("Нет доступа"));
      }

      const [total, paid, pending] = await Promise.all([
        Order.count(),
        Order.count({ where: { paid: true } }),
        Order.count({ where: { paid: false } }),
      ]);

      return res.json({
        success: true,
        total,
        paid,
        pending,
      });
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async getOrderById(req, res, next) {
    try {
      const { id } = req.params;
      const user = req.user;

      const order = await Order.findByPk(id);

      if (!order) {
        return next(ApiError.notFound("Заказ не найден"));
      }

      if (user.role !== "ADMIN" && user.email !== order.email) {
        return next(ApiError.forbidden("Нет доступа к этому заказу"));
      }

      return res.json(order);
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async updateOrder(req, res, next) {
    try {
      const { id } = req.params;
      const { email, phone, price, paid, fio } = req.body;
      const user = req.user;

      if (user.role !== "ADMIN") {
        return next(ApiError.forbidden("Нет доступа"));
      }

      const order = await Order.findByPk(id);

      if (!order) {
        return next(ApiError.notFound("Заказ не найден"));
      }

      await order.update({
        email,
        phone,
        price,
        paid,
        fio,
      });

      return res.json(order);
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async deleteOrder(req, res, next) {
    try {
      const { id } = req.params;
      const user = req.user;

      if (user.role !== "ADMIN") {
        return next(ApiError.forbidden("Нет доступа"));
      }

      const order = await Order.findByPk(id);

      if (!order) {
        return next(ApiError.notFound("Заказ не найден"));
      }

      await order.destroy();

      return res.json({ message: "Заказ успешно удален" });
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async handlePaymentWebhook(req, res) {
    try {
      const event = req.body;
      const eventType = event?.event;
      const paymentId = event?.object?.id;

      if (!eventType || !paymentId) {
        return res.status(400).json({ error: "Invalid webhook payload" });
      }

      const verifiedPayment = await yookassaService.getPayment(paymentId);
      const metadata = verifiedPayment.metadata || {};

      if (eventType === "payment.succeeded" && verifiedPayment.status === "succeeded") {
        let order = metadata.orderId ? await Order.findByPk(metadata.orderId) : null;

        if (!order) {
          order = await Order.findOne({ where: { paymentId } });
        }

        if (order && !order.paid) {
          await order.update({
            paid: true,
            paymentStatus: "succeeded",
            paidAt: new Date(),
            paymentId,
          });
        }
      } else if (eventType === "payment.canceled" && verifiedPayment.status === "canceled") {
        const order = await Order.findOne({ where: { paymentId } });
        if (order) {
          await order.update({
            paymentStatus: "canceled",
          });
        }
      }

      return res.status(200).json({ received: true });
    } catch (error) {
      console.error("Webhook error:", error.message);
      return res.status(200).json({ received: true });
    }
  }

  async checkPaymentStatus(req, res, next) {
    try {
      const { orderId } = req.params;
      const order = await Order.findByPk(orderId);

      if (!order) {
        return next(ApiError.notFound("Заказ не найден"));
      }

      if (order.paid) {
        return res.json({ paid: true, order });
      }

      if (!order.paymentId) {
        return res.json({ paid: false, status: "no_payment_id" });
      }

      try {
        const payment = await yookassaService.getPayment(order.paymentId);

        if (payment.status === "succeeded") {
          await order.update({
            paid: true,
            paymentStatus: "succeeded",
            paidAt: new Date(),
          });
          return res.json({ paid: true, order });
        }

        return res.json({
          paid: false,
          status: payment.status,
          paymentUrl: order.paymentUrl,
        });
      } catch (err) {
        return res.json({ paid: false, status: "unknown", error: err.message });
      }
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }

  async contribute(req, res, next) {
    try {
      const { orderId } = req.params;
      const { contribute } = req.body;
      const user = req.user;

      if (user.role !== "ADMIN") {
        return next(ApiError.forbidden("Нет доступа"));
      }

      const order = await Order.findByPk(orderId);

      if (!order) {
        return next(ApiError.notFound("Заказ не найден"));
      }

      order.contribute = contribute;
      await order.save();

      return res.json(order);
    } catch (err) {
      return next(ApiError.badRequest(err.message));
    }
  }
}

module.exports = new OrderController();
