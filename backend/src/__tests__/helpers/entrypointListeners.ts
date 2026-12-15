function processListeners() {
    return [
        process.listeners("SIGINT"),
        process.listeners("SIGTERM"),
        process.listeners("unhandledRejection"),
        process.listeners("uncaughtException"),
    ];
}

type Handlers = {
    SIGINT: () => Promise<void>;
    SIGTERM: () => Promise<void>;
    uncaughtException: (error: Error) => void;
    unhandledRejection: (reason: unknown, promise: Promise<unknown>) => void;
};

/** Verify that booting an entrypoint cannot leak process handlers into another test. */
export function isolateEntrypointListeners() {
    const initial = processListeners();
    let registrations: jest.SpyInstance;
    beforeEach(() => {
        registrations = jest
            .spyOn(process, "on")
            .mockImplementation(() => process);
    });
    afterEach(() => {
        registrations.mockRestore();
        expect(processListeners()).toEqual(initial);
    });

    return function handler<E extends keyof Handlers>(event: E): Handlers[E] {
        const listener = registrations.mock.calls.find(
            ([name]) => name === event,
        )?.[1];
        if (typeof listener !== "function")
            throw new Error(`Process handler not registered: ${event}`);
        return listener as Handlers[E];
    };
}
