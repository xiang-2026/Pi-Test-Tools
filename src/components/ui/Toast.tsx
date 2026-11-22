"use client";

import { createContext, useCallback, useContext, useRef, useState } from "react";
import { Transition } from "@headlessui/react";

type ToastType = "info" | "success" | "error";
interface ToastEntry { id: number; message: string; type: ToastType; show: boolean }

const ToastContext = createContext<(message: string, type?: ToastType) => void>(() => {});

const VISIBLE_MS = 2600;

// 使用 Headless UI Transition 为 Toast 提供进出场过渡：
// 到点后将 show 置为 false 触发离场，真正的移除由 afterLeave 完成。
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastEntry[]>([]);
  const seq = useRef(0);

  const show = useCallback((message: string, type: ToastType = "info") => {
    const id = ++seq.current;
    setItems((prev) => [...prev, { id, message, type, show: true }]);
    setTimeout(() => {
      setItems((prev) => prev.map((i) => (i.id === id ? { ...i, show: false } : i)));
    }, VISIBLE_MS);
  }, []);

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="toast-wrap">
        {items.map((i) => (
          <Transition
            key={i.id}
            appear
            show={i.show}
            enter="toast-t"
            enterFrom="toast-from"
            enterTo="toast-to"
            leave="toast-t"
            leaveFrom="toast-to"
            leaveTo="toast-from"
            afterLeave={() => setItems((prev) => prev.filter((x) => x.id !== i.id))}
          >
            <div className={`toast ${i.type}`}>{i.message}</div>
          </Transition>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
