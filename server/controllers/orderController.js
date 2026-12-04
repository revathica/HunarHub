const Order = require("../models/Order")
const Entrepreneur = require("../models/Entrepreneur")
const Product = require("../models/Product")
const mongoose = require("mongoose")


const createOrder = async (req, res) => {

  const session = await mongoose.startSession()

  try {
    let createdOrder

    await session.withTransaction(async () => {
      const { items, ...orderDetails } = req.body

      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("Order items are required")
      }

      for (const item of items) {
        if (!mongoose.Types.ObjectId.isValid(item.productId)) {
          throw new Error("Invalid product ID")
        }

        if (!Number.isInteger(item.quantity) || item.quantity < 1) {
          throw new Error("Invalid product quantity")
        }
        console.log("Product ID:", item.productId)
        console.log("Order Quantity:", item.quantity)

        const product = await Product.findOneAndUpdate(
          {
            _id: item.productId,
            stock: { $gte: item.quantity },
            isAvailable: true,
          },
          {
            $inc: { stock: -item.quantity },
          },
          {
            new: true,
            session,
          }
        )
        console.log("Updated Product Stock:", product?.stock)
        if (!product) {
          throw new Error(
            "Insufficient stock or product unavailable"
          )
        }

        item.price = product.price
      }

      const order = await Order.create(
        [{
          ...orderDetails,
          items,
          customerId: req.user.id || req.user._id,
        }],
        { session }
      )

      createdOrder = order[0]
    })

    res.status(201).json({
      message: "Order created successfully",
      order: createdOrder,
    })

  } catch (error) {
    res.status(400).json({
      message: "Failed to create order",
      error: error.message,
    })
  } finally {
    await session.endSession()
  }
}



const getOrders = async (req, res) => {
  try {
    let filter = {}

    if (req.user.role === "customer") {
      filter.customerId = req.user.id
    }

    if (req.user.role === "entrepreneur") {
      const entrepreneur = await Entrepreneur.findOne({
        userId: req.user.id,
      })

      if (!entrepreneur) {
        return res.json([])
      }

      filter.entrepreneurId = entrepreneur._id
    }

    const orders = await Order.find(filter)
      .populate("customerId", "name email phone")
      .populate("entrepreneurId", "businessName skillType")
      .populate("items.productId", "name price entrepreneurId")

    res.json(orders)
  } catch (error) {
    res.status(500).json({
      message: "Failed to fetch orders",
      error: error.message,
    })
  }
}


const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("customerId", "name email phone")
      .populate("entrepreneurId", "businessName skillType")
      .populate("items.productId", "name price")

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      })
    }

    res.json(order)
  } catch (error) {
    res.status(500).json({
      message: "Failed to fetch order",
      error: error.message,
    })
  }
}



const updateOrder = async (req, res) => {
  const session = await mongoose.startSession()

  try {
    const { status } = req.body

    if (!status) {
      return res.status(400).json({
        message: "Order status is required",
      })
    }

    let updatedOrder

    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session)

      if (!order) {
        const error = new Error("Order not found")
        error.statusCode = 404
        throw error
      }

      const userId = req.user.id || req.user._id
      const role = req.user.role

      if (role === "customer") {
        if (order.customerId.toString() !== userId.toString()) {
          const error = new Error("You cannot update this order")
          error.statusCode = 403
          throw error
        }

        if (status !== "completed" || order.status !== "delivered") {
          const error = new Error("You can only confirm a delivered order")
          error.statusCode = 400
          throw error
        }
      } 
      else if (role === "entrepreneur") {
        const entrepreneur = await Entrepreneur.findOne({
          userId: userId,
        }).session(session)

        if (
          !entrepreneur ||
          order.entrepreneurId.toString() !== entrepreneur._id.toString()
        ) {
          const error = new Error("You cannot update this order")
          error.statusCode = 403
          throw error
        }

        const allowedStatuses = [
          "confirmed",
          "processing",
          "delivered",
          "cancelled",
        ]

        if (!allowedStatuses.includes(status)) {
          const error = new Error("Invalid status update")
          error.statusCode = 400
          throw error
        }
      } 
      else if (role === "admin") {
        if (status !== "cancelled") {
          const error = new Error("Admin can only cancel an order here")
          error.statusCode = 403
          throw error
        }
      } 
      else {
        const error = new Error("Not authorized")
        error.statusCode = 403
        throw error
      }

      // Do not allow a cancelled order to be reactivated
      if (order.status === "cancelled" && status !== "cancelled") {
        const error = new Error("Cancelled orders cannot be reactivated")
        error.statusCode = 400
        throw error
      }

      // Restore stock only once when order is cancelled
      if (status === "cancelled" && order.status !== "cancelled") {
        for (const item of order.items) {
          const result = await Product.updateOne(
            { _id: item.productId },
            { $inc: { stock: item.quantity } },
            { session }
          )

          if (result.matchedCount === 0) {
            throw new Error("Product not found while restoring stock")
          }
        }
      }

      order.status = status
      await order.save({ session })

      updatedOrder = order
    })

    res.json({
      message: "Order status updated successfully",
      order: updatedOrder,
    })

  } catch (error) {
    res.status(error.statusCode || 500).json({
      message: "Failed to update order",
      error: error.message,
    })
  } finally {
    await session.endSession()
  }
}



const deleteOrder = async (req, res) => {
  const session = await mongoose.startSession()

  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session)

      if (!order) {
        const error = new Error("Order not found")
        error.statusCode = 404
        throw error
      }

      // Restore stock only for orders that were not cancelled,
      // delivered or completed.
      if (
        ["pending", "confirmed", "processing"].includes(order.status)
      ) {
        for (const item of order.items) {
          const result = await Product.updateOne(
            { _id: item.productId },
            { $inc: { stock: item.quantity } },
            { session }
          )

          if (result.matchedCount === 0) {
            throw new Error("Product not found while restoring stock")
          }
        }
      }

      await Order.deleteOne(
        { _id: order._id },
        { session }
      )
    })

    res.status(200).json({
      message: "Order deleted successfully",
    })

  } catch (error) {
    res.status(error.statusCode || 500).json({
      message: "Failed to delete order",
      error: error.message,
    })
  } finally {
    await session.endSession()
  }
}


module.exports = {
  createOrder,
  getOrders,
  getOrderById,
  updateOrder,
  deleteOrder,
}