export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.2"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      admin_options: {
        Row: {
          is_current: boolean
          membership_open: boolean
          price_discounted_two_term: number
          price_single_term: number
          term: string
        }
        ComputedFields: never
        Insert: {
          is_current?: boolean
          membership_open?: boolean
          price_discounted_two_term?: number
          price_single_term?: number
          term: string
        }
        Update: {
          is_current?: boolean
          membership_open?: boolean
          price_discounted_two_term?: number
          price_single_term?: number
          term?: string
        }
        Relationships: []
      }
      event_form_fields: {
        Row: {
          created_at: string
          event_id: number
          field_type: Database["public"]["Enums"]["EventFormFieldType"]
          help_text: string | null
          id: string
          is_required: boolean
          options: Json | null
          question: string
          sort_order: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          event_id: number
          field_type: Database["public"]["Enums"]["EventFormFieldType"]
          help_text?: string | null
          id: string
          is_required?: boolean
          options?: Json | null
          question: string
          sort_order?: number
          updated_at: string
        }
        Update: {
          created_at?: string
          event_id?: number
          field_type?: Database["public"]["Enums"]["EventFormFieldType"]
          help_text?: string | null
          id?: string
          is_required?: boolean
          options?: Json | null
          question?: string
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "event_form_fields_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events_info"
            referencedColumns: ["id"]
          },
        ]
      }
      event_registration_field_answers: {
        Row: {
          answer_payload: NonNullable<Json>
          created_at: string
          field_id: string
          field_question_snapshot: string
          field_type_snapshot: Database["public"]["Enums"]["EventFormFieldType"]
          id: string
          registration_id: string
        }
        ComputedFields: never
        Insert: {
          answer_payload: NonNullable<Json>
          created_at?: string
          field_id: string
          field_question_snapshot: string
          field_type_snapshot: Database["public"]["Enums"]["EventFormFieldType"]
          id: string
          registration_id: string
        }
        Update: {
          answer_payload?: NonNullable<Json>
          created_at?: string
          field_id?: string
          field_question_snapshot?: string
          field_type_snapshot?: Database["public"]["Enums"]["EventFormFieldType"]
          id?: string
          registration_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "event_registration_field_answers_field_id_fkey"
            columns: ["field_id"]
            isOneToOne: false
            referencedRelation: "event_form_fields"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "event_registration_field_answers_registration_id_fkey"
            columns: ["registration_id"]
            isOneToOne: false
            referencedRelation: "event_registrations"
            referencedColumns: ["id"]
          },
        ]
      }
      event_registration_profiles: {
        Row: {
          email: string
          first_name: string
          gender: Database["public"]["Enums"]["Gender"]
          is_alumnus: boolean
          is_student: boolean
          last_name: string
          phone_number: string
          registration_id: string
          study_program: string | null
          university_name: string
        }
        ComputedFields: never
        Insert: {
          email: string
          first_name: string
          gender: Database["public"]["Enums"]["Gender"]
          is_alumnus: boolean
          is_student: boolean
          last_name: string
          phone_number: string
          registration_id: string
          study_program?: string | null
          university_name: string
        }
        Update: {
          email?: string
          first_name?: string
          gender?: Database["public"]["Enums"]["Gender"]
          is_alumnus?: boolean
          is_student?: boolean
          last_name?: string
          phone_number?: string
          registration_id?: string
          study_program?: string | null
          university_name?: string
        }
        Relationships: [
          {
            foreignKeyName: "event_registration_profiles_registration_id_fkey"
            columns: ["registration_id"]
            isOneToOne: true
            referencedRelation: "event_registrations"
            referencedColumns: ["id"]
          },
        ]
      }
      event_registrations: {
        Row: {
          event_id: number
          id: string
          invitation_snapshot: Database["public"]["Enums"]["Invitation"]
          payment_required: boolean
          quoted_price: number
          siblings_snapshot: Database["public"]["Enums"]["Siblings"]
          status: Database["public"]["Enums"]["EventRegistrationStatus"]
          submitted_at: string
          transaction_id: string | null
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          event_id: number
          id: string
          invitation_snapshot: Database["public"]["Enums"]["Invitation"]
          payment_required?: boolean
          quoted_price: number
          siblings_snapshot: Database["public"]["Enums"]["Siblings"]
          status?: Database["public"]["Enums"]["EventRegistrationStatus"]
          submitted_at?: string
          transaction_id?: string | null
          updated_at: string
          user_id?: string | null
        }
        Update: {
          event_id?: number
          id?: string
          invitation_snapshot?: Database["public"]["Enums"]["Invitation"]
          payment_required?: boolean
          quoted_price?: number
          siblings_snapshot?: Database["public"]["Enums"]["Siblings"]
          status?: Database["public"]["Enums"]["EventRegistrationStatus"]
          submitted_at?: string
          transaction_id?: string | null
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "event_registrations_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events_info"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "event_registrations_transaction_id_fkey"
            columns: ["transaction_id"]
            isOneToOne: false
            referencedRelation: "transactions"
            referencedColumns: ["id"]
          },
        ]
      }
      events_info: {
        Row: {
          address: string
          date: string
          deadline: string
          description: string | null
          end_time: string
          id: number
          invitation: Database["public"]["Enums"]["Invitation"]
          is_open: boolean
          is_published: boolean
          poster: string | null
          price_alumnus: number
          price_member: number
          price_nonmember: number
          siblings: Database["public"]["Enums"]["Siblings"]
          start_time: string
          term: string
          title: string
        }
        ComputedFields: never
        Insert: {
          address: string
          date: string
          deadline: string
          description?: string | null
          end_time: string
          id?: number
          invitation?: Database["public"]["Enums"]["Invitation"]
          is_open?: boolean
          is_published?: boolean
          poster?: string | null
          price_alumnus?: number
          price_member?: number
          price_nonmember?: number
          siblings?: Database["public"]["Enums"]["Siblings"]
          start_time: string
          term: string
          title: string
        }
        Update: {
          address?: string
          date?: string
          deadline?: string
          description?: string | null
          end_time?: string
          id?: number
          invitation?: Database["public"]["Enums"]["Invitation"]
          is_open?: boolean
          is_published?: boolean
          poster?: string | null
          price_alumnus?: number
          price_member?: number
          price_nonmember?: number
          siblings?: Database["public"]["Enums"]["Siblings"]
          start_time?: string
          term?: string
          title?: string
        }
        Relationships: []
      }
      membership_payments: {
        Row: {
          created_at: string
          id: string
          plan: Database["public"]["Enums"]["MembershipPlan"]
          term: string
          transaction_id: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          plan: Database["public"]["Enums"]["MembershipPlan"]
          term: string
          transaction_id?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          plan?: Database["public"]["Enums"]["MembershipPlan"]
          term?: string
          transaction_id?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "membership_payments_transaction_id_fkey"
            columns: ["transaction_id"]
            isOneToOne: false
            referencedRelation: "transactions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "membership_payments_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      pending_membership_checkouts: {
        Row: {
          amount: number
          created_at: string
          expires_at: string
          id: string
          plan: Database["public"]["Enums"]["MembershipPlan"]
          status: string
          stripe_session_id: string | null
          term: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          expires_at: string
          id?: string
          plan: Database["public"]["Enums"]["MembershipPlan"]
          status?: string
          stripe_session_id?: string | null
          term: string
          updated_at?: string
          user_id: string
        }
        Update: {
          amount?: number
          created_at?: string
          expires_at?: string
          id?: string
          plan?: Database["public"]["Enums"]["MembershipPlan"]
          status?: string
          stripe_session_id?: string | null
          term?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      payment_rate_limits: {
        Row: {
          count: number
          key: string
          scope: string
          window_started_at: string
        }
        ComputedFields: never
        Insert: {
          count?: number
          key: string
          scope: string
          window_started_at?: string
        }
        Update: {
          count?: number
          key?: string
          scope?: string
          window_started_at?: string
        }
        Relationships: []
      }
      pending_event_checkouts: {
        Row: {
          answers: NonNullable<Json>
          created_at: string
          event_id: number
          expires_at: string
          id: string
          invitation_snapshot: Database["public"]["Enums"]["Invitation"]
          payment_required: boolean
          profile: NonNullable<Json>
          quoted_price: number
          siblings_snapshot: Database["public"]["Enums"]["Siblings"]
          status: string
          stripe_session_id: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          answers?: NonNullable<Json>
          created_at?: string
          event_id: number
          expires_at: string
          id?: string
          invitation_snapshot: Database["public"]["Enums"]["Invitation"]
          payment_required?: boolean
          profile: NonNullable<Json>
          quoted_price: number
          siblings_snapshot: Database["public"]["Enums"]["Siblings"]
          status?: string
          stripe_session_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          answers?: NonNullable<Json>
          created_at?: string
          event_id?: number
          expires_at?: string
          id?: string
          invitation_snapshot?: Database["public"]["Enums"]["Invitation"]
          payment_required?: boolean
          profile?: NonNullable<Json>
          quoted_price?: number
          siblings_snapshot?: Database["public"]["Enums"]["Siblings"]
          status?: string
          stripe_session_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "pending_event_checkouts_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events_info"
            referencedColumns: ["id"]
          },
        ]
      }
      social_stats: {
        Row: {
          follower_count: number
          handle: string | null
          platform: string
          synced_at: string
        }
        ComputedFields: never
        Insert: {
          follower_count: number
          handle?: string | null
          platform: string
          synced_at?: string
        }
        Update: {
          follower_count?: number
          handle?: string | null
          platform?: string
          synced_at?: string
        }
        Relationships: []
      }
      stat_totals: {
        Row: {
          base_value: number
          lifetime_count: number
          metric: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          base_value?: number
          lifetime_count?: number
          metric: string
          updated_at?: string
        }
        Update: {
          base_value?: number
          lifetime_count?: number
          metric?: string
          updated_at?: string
        }
        Relationships: []
      }
      transactions: {
        Row: {
          amount: number
          created_at: string
          currency: string
          id: string
          paid_at: string | null
          payment_status: Database["public"]["Enums"]["PaymentStatus"]
          source: Database["public"]["Enums"]["TransactionSource"]
          stripe_session_id: string | null
          term: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          currency?: string
          id?: string
          paid_at?: string | null
          payment_status?: Database["public"]["Enums"]["PaymentStatus"]
          source: Database["public"]["Enums"]["TransactionSource"]
          stripe_session_id?: string | null
          term: string
          user_id?: string | null
        }
        Update: {
          amount?: number
          created_at?: string
          currency?: string
          id?: string
          paid_at?: string | null
          payment_status?: Database["public"]["Enums"]["PaymentStatus"]
          source?: Database["public"]["Enums"]["TransactionSource"]
          stripe_session_id?: string | null
          term?: string
          user_id?: string | null
        }
        Relationships: []
      }
      users: {
        Row: {
          created_at: string
          first_name: string
          gender: Database["public"]["Enums"]["Gender"]
          id: string
          last_name: string
          phone_number: string
          role: Database["public"]["Enums"]["Role"]
          study_program: string
          term: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          first_name: string
          gender: Database["public"]["Enums"]["Gender"]
          id: string
          last_name: string
          phone_number?: string
          role?: Database["public"]["Enums"]["Role"]
          study_program: string
          term: string
        }
        Update: {
          created_at?: string
          first_name?: string
          gender?: Database["public"]["Enums"]["Gender"]
          id?: string
          last_name?: string
          phone_number?: string
          role?: Database["public"]["Enums"]["Role"]
          study_program?: string
          term?: string
        }
        Relationships: []
      }
    }
    Views: {
      site_stats: {
        Row: {
          metric: string | null
          value: number | null
        }
        ComputedFields: never
        Relationships: []
      }
    }
    Functions: {
      cleanup_ephemeral_payment_rows: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      commit_free_event_registration: {
        Args: {
          p_answers?: Json
          p_event_id: number
          p_invitation_snapshot: Database["public"]["Enums"]["Invitation"]
          p_profile: Json
          p_siblings_snapshot: Database["public"]["Enums"]["Siblings"]
          p_user_id: string
        }
        Returns: Json
      }
      commit_paid_membership_checkout: {
        Args: {
          p_amount_total: number
          p_checkout_id: string | null
          p_currency: string
          p_paid_at: string
          p_plan: Database["public"]["Enums"]["MembershipPlan"] | null
          p_stripe_session_id: string
          p_term: string | null
          p_user_id: string | null
        }
        Returns: Json
      }
      commit_paid_event_checkout: {
        Args: {
          p_amount_total: number
          p_checkout_id: string
          p_currency: string
          p_paid_at?: string
          p_stripe_session_id: string
        }
        Returns: Json
      }
      consume_payment_rate_limit: {
        Args: {
          p_key: string
          p_limit: number
          p_scope: string
          p_window_seconds: number
        }
        Returns: boolean
      }
      is_admin: { Args: Record<PropertyKey, never>; Returns: boolean }
      refresh_stat_totals: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
    }
    Enums: {
      EventFormFieldType: "short_text" | "checkbox_multi" | "radio_single"
      EventRegistrationStatus:
        | "pending"
        | "confirmed"
        | "cancelled"
        | "waitlisted"
      Gender: "male" | "female"
      Invitation:
        | "members"
        | "non_members"
        | "alumni"
        | "all_students"
        | "non_students"
      MembershipPlan: "single_term" | "two_term"
      PaymentStatus: "unpaid" | "paid" | "refunded" | "failed"
      Role: "user" | "admin"
      Siblings: "brothers" | "sisters" | "all"
      TransactionSource: "event" | "membership" | "donation"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {
      EventFormFieldType: ["short_text", "checkbox_multi", "radio_single"],
      EventRegistrationStatus: [
        "pending",
        "confirmed",
        "cancelled",
        "waitlisted",
      ],
      Gender: ["male", "female"],
      Invitation: [
        "members",
        "non_members",
        "alumni",
        "all_students",
        "non_students",
      ],
      MembershipPlan: ["single_term", "two_term"],
      PaymentStatus: ["unpaid", "paid", "refunded", "failed"],
      Role: ["user", "admin"],
      Siblings: ["brothers", "sisters", "all"],
      TransactionSource: ["event", "membership", "donation"],
    },
  },
} as const
