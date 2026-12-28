import type { Database } from ']/types/types';
import { supabase } from ']/client';
import { fixEventDateTimeFormat, toEventFormFieldResponse } from './shared.ts';

type EventRow = Database['public']['Tables']['events_info']['Row'];
type EventFormFieldRow = Database['public']['Tables']['event_form_fields']['Row'];
type RegistrationStatus = Database['public']['Enums']['EventRegistrationStatus'];

type CurrentEventResponse = EventRow & {
    is_registered: boolean;
    is_pending_payment: boolean;
    pending_checkout_id: string | null;
};

type EventByIdResponse = CurrentEventResponse & {
    form_fields?: ReturnType<typeof toEventFormFieldResponse>[];
};

/**
 * Registration state for one user + one event. Paid events only create a
 * registration row after payment is verified, so a non-cancelled row is a
 * registration; the payment check remains as defense-in-depth. An abandoned
 * paid checkout lives in pending_event_checkouts and is surfaced as a
 * "Complete payment" prompt (never as an admin-visible registration). The
 * status field stays admin-driven (attendance) — payment state is separate.
 */
type RegistrationState = {
    is_registered: boolean;
    is_pending_payment: boolean;
    pending_checkout_id: string | null;
};

const NO_REGISTRATION: RegistrationState = {
    is_registered: false,
    is_pending_payment: false,
    pending_checkout_id: null,
};

const getOptionalUser = async () => {
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser();

    if (userError && !/Auth session missing/i.test(userError.message)) {
        throw new Error(userError.message);
    }

    return user;
};

/** True only for fully signed-up members (not anonymous). */
const isMember = (user: { is_anonymous?: boolean } | null) =>
    user !== null && !user.is_anonymous;

const getRegistrationStates = async (
    userId: string,
    eventIds: number[],
): Promise<Map<number, RegistrationState>> => {
    const states = new Map<number, RegistrationState>();
    if (eventIds.length === 0) {
        return states;
    }

    const [registrationsResult, pendingResult] = await Promise.all([
        supabase
            .from('event_registrations')
            .select('event_id, id, payment_required, transaction:transactions(payment_status)')
            .eq('user_id', userId)
            .neq('status', 'cancelled' as RegistrationStatus)
            .in('event_id', eventIds),
        supabase
            .from('pending_event_checkouts')
            .select('id, event_id')
            .eq('user_id', userId)
            .in('status', ['open', 'processing'])
            .in('event_id', eventIds),
    ]);

    if (registrationsResult.error) {
        throw new Error(registrationsResult.error.message);
    }
    if (pendingResult.error) {
        throw new Error(pendingResult.error.message);
    }

    const registeredEventIds = new Set<number>();
    for (const registration of registrationsResult.data ?? []) {
        const isReal =
            !registration.payment_required || registration.transaction?.payment_status === 'paid';
        if (!isReal) continue;
        registeredEventIds.add(registration.event_id);
        states.set(registration.event_id, {
            is_registered: true,
            is_pending_payment: false,
            pending_checkout_id: null,
        });
    }

    for (const pending of pendingResult.data ?? []) {
        if (registeredEventIds.has(pending.event_id)) continue;
        states.set(pending.event_id, {
            is_registered: false,
            is_pending_payment: true,
            pending_checkout_id: pending.id,
        });
    }

    return states;
};

const getSingleEventWithAccess = async (eventId: number) => {
    const user = await getOptionalUser();
    const { data: event, error } = await supabase
        .from('events_info')
        .select('*')
        .eq('id', eventId)
        .single();

    if (error || !event || event.is_published === false) {
        throw new Error('Event id does not exist in DB.');
    }

    if (!isMember(user) && event.invitation === 'members') {
        throw new Error('Access denied.');
    }

    return { user, event: event as EventRow };
};

export const fetchCurrentEvents = async () => {
    const user = await getOptionalUser();

    const today = new Date().toISOString().split('T')[0];

    let eventsQuery = supabase
        .from('events_info')
        .select('id,title,date,start_time,end_time,deadline,address,invitation,siblings,price_member,price_nonmember,poster,is_open,term')
        .eq('is_published', true)
        .gte('date', today)
        .order('date', { ascending: false });

    if (!isMember(user)) {
        eventsQuery = eventsQuery.neq('invitation', 'members');
    }

    const { data, error } = await eventsQuery;

    if (error) {
        throw new Error(error.message);
    }

    const events = (data ?? []) as EventRow[];
    const registrationStates = user
        ? await getRegistrationStates(user.id, events.map((event) => event.id))
        : new Map<number, RegistrationState>();

    return events.map((event): CurrentEventResponse => ({
        ...fixEventDateTimeFormat(event),
        ...(registrationStates.get(event.id) ?? NO_REGISTRATION),
    }));
};

export const fetchPastEvents = async () => {
    const user = await getOptionalUser();
    const nowIso = new Date().toISOString();

    let eventsQuery = supabase
        .from('events_info')
        .select('*')
        .eq('is_published', true)
        .lt('deadline', nowIso)
        .order('deadline', { ascending: false });

    if (!isMember(user)) {
        eventsQuery = eventsQuery.neq('invitation', 'members');
    }

    const { data, error } = await eventsQuery;
    if (error) {
        throw new Error(error.message);
    }

    const events = (data ?? []) as EventRow[];
    const registrationStates = user
        ? await getRegistrationStates(user.id, events.map((event) => event.id))
        : new Map<number, RegistrationState>();

    return events.map((event): CurrentEventResponse => ({
        ...fixEventDateTimeFormat(event),
        ...(registrationStates.get(event.id) ?? NO_REGISTRATION),
    }));
};

export const fetchEventById = async (eventId: number, includeFormFields = true): Promise<EventByIdResponse> => {
    const { user, event } = await getSingleEventWithAccess(eventId);
    let registrationState: RegistrationState = NO_REGISTRATION;

    if (user) {
        const { data: existing, error: registrationError } = await supabase
            .from('event_registrations')
            .select('id, payment_required, transaction:transactions(payment_status)')
            .eq('event_id', event.id)
            .eq('user_id', user.id)
            .neq('status', 'cancelled' as RegistrationStatus)
            .limit(1)
            .maybeSingle();

        if (registrationError) {
            throw new Error(registrationError.message);
        }

        if (existing) {
            const isReal =
                !existing.payment_required || existing.transaction?.payment_status === 'paid';
            if (isReal) {
                registrationState = {
                    is_registered: true,
                    is_pending_payment: false,
                    pending_checkout_id: null,
                };
            }
        }

        if (!registrationState.is_registered) {
            const { data: pending, error: pendingError } = await supabase
                .from('pending_event_checkouts')
                .select('id')
                .eq('event_id', event.id)
                .eq('user_id', user.id)
                .in('status', ['open', 'processing'])
                .limit(1)
                .maybeSingle();

            if (pendingError) {
                throw new Error(pendingError.message);
            }

            if (pending) {
                registrationState = {
                    is_registered: false,
                    is_pending_payment: true,
                    pending_checkout_id: pending.id,
                };
            }
        }
    }

    if (!includeFormFields) {
        return {
            ...fixEventDateTimeFormat(event),
            ...registrationState,
        };
    }

    const { data: fields, error: fieldsError } = await supabase
        .from('event_form_fields')
        .select('*')
        .eq('event_id', event.id)
        .order('sort_order', { ascending: true });

    if (fieldsError) {
        throw new Error(fieldsError.message);
    }

    return {
        ...fixEventDateTimeFormat(event),
        form_fields: ((fields ?? []) as EventFormFieldRow[]).map(toEventFormFieldResponse),
        ...registrationState,
    };
};

export const fetchEventIcs = async (eventId: number): Promise<string> => {
    const { data, error } = await supabase.functions.invoke('events-ics', {
        body: { eventId },
    });

    if (error) {
        throw new Error(error.message);
    }

    if (typeof data === 'string') {
        return data;
    }

    if (data && typeof data === 'object' && typeof (data as { ics?: unknown }).ics === 'string') {
        return (data as { ics: string }).ics;
    }

    throw new Error('Invalid ICS response payload');
};
