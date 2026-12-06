'use strict';

/**
 * @file services/socketService.js
 * @description Manages Socket.IO instance and emits real-time events safely.
 */

let io = null;

const setIoInstance = (ioInstance) => {
  io = ioInstance || null;
};

const getIoInstance = () => io;

const emitProgress = (event, data) => {
  if (!event) return;
  if (io && typeof io.emit === 'function') {
    io.emit(event, data);
  } else {
    console.warn('[SocketService] Socket.IO not initialized. Event skipped:', event);
  }
};

const emitToRoom = (room, event, data) => {
  if (!event) return;
  if (!io) {
    console.warn('[SocketService] Socket.IO not initialized. Room event skipped:', event);
    return;
  }
  if (room !== undefined && room !== null && String(room).trim() !== '' && typeof io.to === 'function') {
    io.to(String(room).trim()).emit(event, data);
  } else if (typeof io.emit === 'function') {
    io.emit(event, data);
  }
};

const emitToBuyer = (buyerId, event, data) => {
  emitToRoom(buyerId, event, data);
};

module.exports = {
  setIoInstance,
  getIoInstance,
  emitProgress,
  emitToRoom,
  emitToBuyer
};