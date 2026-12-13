export default function OldExportedOrdersCleanup() {
  return (
    <section
      role="status"
      style={{
        marginTop: 18,
        padding: 16,
        background: "#fff7ed",
        border: "1px solid #fed7aa",
        borderRadius: 12,
      }}
    >
      <strong>Suppression permanente temporairement désactivée</strong>
      <p style={{ margin: "7px 0 0", color: "#7c2d12", fontSize: 13 }}>
        La suppression définitive des commandes est temporairement désactivée
        dans l’attente d’une politique de rétention tenant compte des expéditions
        Navex. Aucune commande ne sera supprimée.
      </p>
    </section>
  );
}
