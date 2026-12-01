const axios = require("axios");
const { v4: uuidv4 } = require("uuid");

class YooKassaService {
  constructor() {
    this.shopId = process.env.YOOKASSA_SHOP_ID;
    this.secretKey = process.env.YOOKASSA_SECRET_KEY;
    this.returnUrl = process.env.YOOKASSA_RETURN_URL;
    this.apiUrl = "https://api.yookassa.ru/v3";
    this.auth = Buffer.from(`${this.shopId}:${this.secretKey}`).toString("base64");
  }

  async createPayment(amount, description, metadata = {}, receiptData = null) {
    const idempotenceKey = uuidv4();

    const payload = {
      amount: {
        value: amount.toFixed(2),
        currency: "RUB",
      },
      confirmation: {
        type: "redirect",
        return_url: this.returnUrl,
      },
      capture: true,
      description: description || "Оплата заказа",
      metadata: {
        ...metadata,
        created_at: new Date().toISOString(),
      },
    };

    if (receiptData && receiptData.email) {
      payload.receipt = {
        customer: {
          email: receiptData.email,
          ...(receiptData.fio && { full_name: receiptData.fio }),
        },
        items: [
          {
            description: receiptData.description || "Оплата услуг",
            amount: {
              value: amount.toFixed(2),
              currency: "RUB",
            },
            quantity: "1.0",
            vat_code: receiptData.vatCode || "1",
            payment_mode: "full_payment",
            payment_subject: "service",
          },
        ],
      };
    }

    return this.sendRequest("/payments", payload, idempotenceKey);
  }

  async sendRequest(endpoint, payload, idempotenceKey) {
    try {
      const response = await axios({
        method: "POST",
        url: `${this.apiUrl}${endpoint}`,
        headers: {
          "Content-Type": "application/json",
          "Idempotence-Key": idempotenceKey,
          Authorization: `Basic ${this.auth}`,
          Accept: "application/json",
        },
        data: payload,
        timeout: 45000,
      });

      return response.data;
    } catch (error) {
      if (error.response) {
        throw new Error(
          `YooKassa API error ${error.response.status}: ${JSON.stringify(error.response.data)}`,
        );
      }
      if (error.code === "ECONNREFUSED") {
        throw new Error("Не удалось подключиться к платежному шлюзу.");
      }
      if (error.code === "ETIMEDOUT") {
        throw new Error("Превышено время ожидания ответа от платежного шлюза.");
      }
      throw new Error(`Ошибка соединения: ${error.message}`);
    }
  }

  async getPayment(paymentId) {
    try {
      const response = await axios({
        method: "GET",
        url: `${this.apiUrl}/payments/${paymentId}`,
        headers: {
          Authorization: `Basic ${this.auth}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      });

      return response.data;
    } catch (error) {
      if (error.response?.status === 404) {
        throw new Error("Платеж не найден");
      }
      throw error;
    }
  }
}

module.exports = new YooKassaService();
